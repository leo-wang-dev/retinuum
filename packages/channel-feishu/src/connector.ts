/**
 * 飞书渠道：飞书事件 → 公共渠道（@retinuum/channel），公共渠道要发的 → 飞书接口。
 * 往哪条线、回复给谁、推送、审批都在公共渠道里；这里只管飞书的收发和解析。
 */
import { approvalText, CARD_ANSWER_MS, createChannel, createInboundQueue, within, type ChannelMessage, type ChannelOptions } from "@retinuum/channel";
import type { FeishuApi, Outgoing } from "./api.ts";
import { parseMessage, type FeishuMessage } from "./parse.ts";

export interface FeishuReceiveEvent {
  sender: { sender_id?: { open_id?: string }; sender_type?: string };
  message: FeishuMessage;
}

export interface FeishuCardAction {
  operator?: { open_id?: string };
  action?: { value?: Record<string, unknown> };
}

export interface FeishuConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerId" | "ownerHint"> {
  api: FeishuApi;
  appId: string;
  botOpenId: string;
  /** 主人的 open_id（每个应用不一样）。没设时私聊只回一句怎么设。 */
  ownerOpenId?: string;
}

/** 卡片（旧版结构，lark_md 渲染 markdown；和 YOS 一样）。 */
export function textCard(text: string, header?: { title: string; template?: string }) {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    ...(header ? { header: { template: header.template ?? "blue", title: { tag: "plain_text", content: header.title } } } : {}),
    elements: [{ tag: "div", text: { tag: "lark_md", content: text || "…" } }] as object[],
  };
}

export function createFeishuConnector(o: FeishuConnectorOptions) {
  const { api } = o;
  const bot = { openId: o.botOpenId, appId: o.appId };
  const out = (text: string, header?: { title: string; template?: string }): Outgoing => ({ card: textCard(text, header), text });

  const channel = createChannel({
    ...o,
    name: "feishu",
    ownerId: o.ownerOpenId,
    ownerHint: (id) => `还没设置主人。是你的话，把 FEISHU_OWNER_OPEN_ID 设成 ${id} 后重启飞书连接器。`,
    out: {
      maxText: 4000,
      async reply(to, text) {
        await api.reply({ messageId: to.messageId, chatId: to.conversation }, out(text));
      },
      async toOwner(text) {
        await api.sendToUser(o.ownerOpenId!, out(text));
      },
      async approvalCard(a, how) {
        const value = (choice: string) => ({ n: a.n, choice });
        const card = textCard(`${approvalText(a)}\n\n点按钮，或${how}`, { title: `需要你确认 #${a.n}`, template: "orange" });
        card.elements.push({
          tag: "action",
          actions: [
            { tag: "button", text: { tag: "plain_text", content: "允许这次" }, type: "primary", value: value("once") },
            { tag: "button", text: { tag: "plain_text", content: "以后都允许" }, type: "default", value: value("always") },
            { tag: "button", text: { tag: "plain_text", content: "拒绝" }, type: "danger", value: value("deny") },
          ],
        });
        return api.sendToUser(o.ownerOpenId!, { card, text: `需要你确认 #${a.n}：${a.name}。${how}` });
      },
      async approvalDone(handle, a, result) {
        await api.updateCard(handle, textCard(`**${result}**`, { title: `需要你确认 #${a.n}`, template: "grey" }));
      },
      async sendFile(to, path) {
        await api.sendFile(to === "owner" ? { openId: o.ownerOpenId! } : { messageId: to.messageId, chatId: to.conversation }, path);
      },
      async working(to) {
        if (to.messageId) await api.react(to.messageId, "OnIt");
      },
    },
  });

  async function handle(ev: FeishuReceiveEvent): Promise<void> {
    const m = ev.message;
    const from = ev.sender.sender_id?.open_id ?? "";
    // 自己发的不处理（YOS :1075）
    if (ev.sender.sender_type === "app" || from === o.botOpenId) return;
    let p = parseMessage(m, bot);
    if (p.needsRawCard) {
      const raw = await api.getMessage(m.message_id).catch(() => undefined);
      if (raw) p = { ...parseMessage({ ...m, content: raw.content }, bot), mentioned: p.mentioned };
    }
    let quote: string | undefined;
    if (m.parent_id) {
      const parent = await api.getMessage(m.parent_id).catch(() => undefined);
      quote = (parent && parseMessage(parent, bot).text) || undefined;
    }
    const msg: ChannelMessage = {
      conversation: m.chat_id,
      messageId: m.message_id,
      sender: from,
      senderName: await api.userName(from),
      group: m.chat_type !== "p2p",
      mentioned: p.mentioned,
      text: p.text,
      quote,
      files: p.media.map((x) => ({ name: x.name, kind: x.kind, save: (dest: string) => api.download(m.message_id, x.key, x.type, dest) })),
    };
    if (!msg.text && !msg.files?.length) return;
    await channel.receive(msg);
  }

  async function onCardAction(ev: FeishuCardAction): Promise<{ toast: { type: "success" | "error" | "info"; content: string } }> {
    const v = ev.action?.value ?? {};
    const choice = v.choice as "once" | "always" | "deny";
    if (!["once", "always", "deny"].includes(choice) || typeof v.n !== "number") return { toast: { type: "error", content: "这张卡片看不懂" } };
    const answering = channel.answer(v.n, choice, ev.operator?.open_id ?? "");
    const r = await within(answering, CARD_ANSWER_MS);
    if (!r) {
      // 网关慢：先回「处理中」。答成了卡片照常由审批事件改成结果；没答成的私聊告诉主人（toast 已经回过了）
      void answering.then((late) => (late.ok ? undefined : api.sendToUser(o.ownerOpenId!, out(late.text)))).catch(() => {});
      return { toast: { type: "info", content: "处理中…" } };
    }
    return { toast: { type: r.ok ? "success" : r.text === "只有主人能批" ? "error" : "info", content: r.text } };
  }

  // SDK 在 handler 返回后就回飞书「收到」：先落盘（accept 返回前就写好了），交给网关失败的下次启动再投
  const queue = createInboundQueue<FeishuReceiveEvent>({ data: o.data, name: "feishu", handle, log: o.log });
  /** 长连接推来的一条消息。返回前已经落盘；返回的 Promise 是交给网关的结果。 */
  const onMessage = (ev: FeishuReceiveEvent): Promise<void> => (ev.message?.message_id ? queue.accept(ev.message.message_id, ev) : handle(ev));

  return {
    onMessage,
    onCardAction,
    /** 开始听一家子的事件；上次没交给网关的消息再投一遍。 */
    start(): Promise<void> {
      channel.start();
      return queue.replay();
    },
    stop: channel.stop,
  };
}
