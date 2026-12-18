/**
 * 飞书渠道：飞书的消息投进一家子的对话线，每一轮的回复发回去，审批变成卡片按钮。
 * 接的是 Home（本进程的，或经网关连上的），不管分身怎么跑。
 *
 * 往哪条线：
 * - 主人私聊 → main 和主人的私聊（和终端是同一条线）；来源 owner。
 * - 别人私聊 → 默认不接（回一句只服务主人）；allowVisitors 时进一条访客线，按外部内容。
 * - 群里 @ 机器人 → 这个群的线（默认归 main，groups 可指定分身）；不是主人说的按外部内容，来源 channel。
 *   没 @ 的群消息先攒着（每个群最多 20 条），下次有人 @ 时作为前情一起投进去（YOS 的做法）。
 *
 * 回复发到哪：绑在这一轮上，不按会话记（YOS ad91d01：会话轮换后回复找不到地方）。
 * - 这一轮收到过飞书来的消息 → 回复最后那条。
 * - 主人私聊里没有飞书消息、但有定时任务或别的分身的消息 → 推到主人飞书私聊（手机通知）。
 * - 只有主人在终端说的话 → 不推。
 * 每一轮结束时发一次最终回复：不做流式卡片，避开 YOS 连发两条时第二条回复丢掉的坑（26e5b46）。
 */
import type { ThreadKey } from "@retinuum/core";
import type { Home, HomeEvent } from "@retinuum/home";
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

export interface FeishuConnectorOptions {
  home: Home;
  api: FeishuApi;
  appId: string;
  botOpenId: string;
  /** 主人的 open_id（每个应用不一样）。没设时私聊只回一句怎么设。 */
  ownerOpenId?: string;
  /** 群 chat_id → 分身；没列的群归 main。 */
  groups?: Record<string, string>;
  /** 群里只在被 @ 时回，默认 true。 */
  requireMention?: boolean;
  /** 接不接陌生人私聊，默认不接。 */
  allowVisitors?: boolean;
  log?: (s: string) => void;
}

const MAX_CARD_TEXT = 4000;
const BUFFER_LINES = 20;
const keyStr = (k: ThreadKey) => `${k.persona}/${k.thread}`;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** 卡片（旧版结构，lark_md 渲染 markdown；和 YOS 一样）。 */
export function textCard(text: string, header?: { title: string; template?: string }) {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    ...(header ? { header: { template: header.template ?? "blue", title: { tag: "plain_text", content: header.title } } } : {}),
    elements: [{ tag: "div", text: { tag: "lark_md", content: text || "…" } }],
  };
}

/** 长文按段切开，每段一张卡片；尽量在换行处切。 */
export function chunks(text: string, max = MAX_CARD_TEXT): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.55) cut = max;
    // 不把 emoji 这种两个码元的字符切成两半
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

const CHOICE_TEXT = { once: "已允许这一次", always: "已允许，以后都不再问", deny: "已拒绝", expired: "超时没回，按拒绝处理", aborted: "这一轮被中断了" } as const;

export function createFeishuConnector(o: FeishuConnectorOptions) {
  const { home, api } = o;
  const log = o.log ?? (() => {});
  const requireMention = o.requireMention ?? true;
  const buffers = new Map<string, string[]>(); // 群 chat_id → 没 @ 的消息
  const targets = new Map<string, { messageId: string; chatId: string }>(); // msgId → 回到哪
  const turns = new Map<string, { replyTo?: { messageId: string; chatId: string }; sources: Set<string>; text: string }>();
  const queued = new Map<string, Map<number, string>>(); // 线 → inbox/queued 的 seq → msgId
  const cards = new Map<string, string>(); // 线#审批编号 → 卡片消息 id
  const numbered = new Map<number, { key: ThreadKey; seq: number }>(); // 卡片上的编号 → 审批（文字回 y 2 时用）
  let cardNo = 0;
  const chains = new Map<string, Promise<unknown>>(); // 每条线的发送排队，保证先后

  const serial = (k: string, job: () => Promise<unknown>) => {
    const next = (chains.get(k) ?? Promise.resolve()).then(job).catch((err) => log(`飞书发送出错：${err instanceof Error ? err.message : err}`));
    chains.set(k, next);
    return next;
  };
  const out = (text: string, header?: { title: string; template?: string }): Outgoing => ({ card: textCard(text, header), text });
  const nameOf = async (openId: string) => (await api.userName(openId)) ?? openId.slice(-6);

  async function onMessage(ev: FeishuReceiveEvent): Promise<void> {
    const m = ev.message;
    const from = ev.sender.sender_id?.open_id ?? "";
    // 自己发的不处理（YOS :1075）
    if (ev.sender.sender_type === "app" || from === o.botOpenId) return;
    if (!ID.test(m.chat_id) || !ID.test(m.message_id)) return;
    let p = parseMessage(m, { openId: o.botOpenId, appId: o.appId });
    if (p.needsRawCard) {
      const raw = await api.getMessage(m.message_id).catch(() => undefined);
      if (raw) p = { ...parseMessage({ ...m, content: raw.content }, { openId: o.botOpenId, appId: o.appId }), mentioned: p.mentioned };
    }
    let text = p.text;
    if (m.parent_id) {
      const parent = await api.getMessage(m.parent_id).catch(() => undefined);
      const quoted = parent && parseMessage(parent, { openId: o.botOpenId, appId: o.appId }).text;
      if (quoted) text = `[引用：${quoted.slice(0, 500)}]\n${text}`;
    }
    if (!text) return;
    const isOwner = !!o.ownerOpenId && from === o.ownerOpenId;
    const msgId = `feishu:${m.message_id}`;
    targets.set(msgId, { messageId: m.message_id, chatId: m.chat_id });

    if (m.chat_type === "p2p") {
      if (!o.ownerOpenId) {
        log(`还没设主人：给机器人发私聊的人 open_id 是 ${from}`);
        await api.reply({ messageId: m.message_id, chatId: m.chat_id }, out(`还没设置主人。是你的话，把 FEISHU_OWNER_OPEN_ID 设成 ${from} 后重启飞书连接器。`));
        return;
      }
      if (isOwner) {
        // 卡片按钮的回调收不到时（长连接是否支持回调看应用配置），回 y 2 / a 2 / n 2 也能批；只有一张卡在等时编号可省
        const ans = /^([yan])(?:\s*#?(\d+))?$/i.exec(text);
        if (ans && numbered.size > 0) {
          const n = ans[2] ? Number(ans[2]) : numbered.size === 1 ? [...numbered.keys()][0]! : undefined;
          const a = n !== undefined ? numbered.get(n) : undefined;
          const choice = ({ y: "once", a: "always", n: "deny" } as const)[ans[1]!.toLowerCase() as "y" | "a" | "n"];
          const msg = !a ? `现在有 ${numbered.size} 张卡在等（${[...numbered.keys()].map((x) => `#${x}`).join(" ")}），回 y <编号> 指明是哪张` : home.answer(a.key, a.seq, choice) ? CHOICE_TEXT[choice] : "这张卡已经处理过了";
          await api.reply({ messageId: m.message_id, chatId: m.chat_id }, out(msg));
          return;
        }
        await home.send(home.ownerDm("main"), text, { source: "owner", msgId });
        return;
      }
      if (!o.allowVisitors) {
        await api.reply({ messageId: m.message_id, chatId: m.chat_id }, out("我是私人助理，只服务我的主人。"));
        return;
      }
      if (!ID.test(from)) return;
      const key: ThreadKey = { persona: "main", thread: `feishu-dm-${from}`, trust: { kind: "visitor", id: from } };
      await home.send(key, `[${await nameOf(from)}] ${text}`, { source: "channel", external: true, msgId });
      return;
    }

    // 群
    const persona = o.groups?.[m.chat_id] ?? "main";
    const line = `[${await nameOf(from)}${isOwner ? "（主人）" : ""}] ${text}`;
    if (requireMention && !p.mentioned) {
      const b = buffers.get(m.chat_id) ?? [];
      b.push(line);
      if (b.length > BUFFER_LINES) b.shift();
      buffers.set(m.chat_id, b);
      return;
    }
    const key: ThreadKey = { persona, thread: `feishu-${m.chat_id}`, trust: { kind: "group", id: m.chat_id } };
    const before = buffers.get(m.chat_id) ?? [];
    buffers.delete(m.chat_id);
    // 前情单独投一件（别人说的，按外部内容），不和主人的话混在一起：压缩时主人原话只认 owner 来源
    if (before.length) await home.send(key, `群里之前的消息：\n${before.join("\n")}`, { source: "channel", external: true, msgId: `${msgId}:before` });
    await home.send(key, line, isOwner ? { source: "owner", msgId } : { source: "channel", external: true, msgId });
  }

  async function onCardAction(ev: FeishuCardAction): Promise<{ toast: { type: "success" | "error" | "info"; content: string } }> {
    // 只有主人能批（卡片可能被转发到别处）
    if (!o.ownerOpenId || ev.operator?.open_id !== o.ownerOpenId) return { toast: { type: "error", content: "只有主人能批" } };
    const v = ev.action?.value ?? {};
    const choice = v.choice as "once" | "always" | "deny";
    let key: ThreadKey;
    try {
      key = JSON.parse(String(v.key));
    } catch {
      return { toast: { type: "error", content: "这张卡片看不懂" } };
    }
    if (!["once", "always", "deny"].includes(choice) || typeof v.seq !== "number") return { toast: { type: "error", content: "这张卡片看不懂" } };
    const ok = home.answer(key, v.seq, choice);
    return ok ? { toast: { type: "success", content: CHOICE_TEXT[choice] } } : { toast: { type: "info", content: "这张卡已经处理过了" } };
  }

  function approvalCard(a: { key: ThreadKey; seq: number; name: string; args: unknown; reason: string }, n: number, answered?: keyof typeof CHOICE_TEXT) {
    const where = a.key.thread === "owner-dm" ? a.key.persona : `${a.key.persona} · ${a.key.thread}`;
    // 写文件的卡整段给主人看：写的可能是分身的做法（AGENT.md），会成为它长期的提示词
    const args = JSON.stringify(a.args, null, 2);
    const shown = a.name === "write" || a.name === "edit" ? args : args.length > 600 ? args.slice(0, 600) + "…" : args;
    const body = `**${a.name}**（${where}）\n\`\`\`\n${shown}\n\`\`\`\n原因：${a.reason}`;
    const value = (choice: string) => ({ key: JSON.stringify(a.key), seq: a.seq, choice });
    const card = textCard(answered ? `${body}\n\n**${CHOICE_TEXT[answered]}**` : `${body}\n\n点按钮，或回 y ${n}（这次允许）/ a ${n}（以后都允许）/ n ${n}（拒绝）`, { title: `需要你确认 #${n}`, template: answered ? "grey" : "orange" });
    if (!answered)
      (card.elements as object[]).push({
        tag: "action",
        actions: [
          { tag: "button", text: { tag: "plain_text", content: "允许这次" }, type: "primary", value: value("once") },
          { tag: "button", text: { tag: "plain_text", content: "以后都允许" }, type: "default", value: value("always") },
          { tag: "button", text: { tag: "plain_text", content: "拒绝" }, type: "danger", value: value("deny") },
        ],
      });
    return card;
  }

  function sendApproval(a: { key: ThreadKey; seq: number; name: string; args: unknown; reason: string }) {
    if (!o.ownerOpenId) return;
    const id = `${keyStr(a.key)}#${a.seq}`;
    if (cards.has(id)) return;
    cards.set(id, "");
    const n = ++cardNo;
    numbered.set(n, { key: a.key, seq: a.seq });
    void serial("approvals", async () => {
      const mid = await api.sendToUser(o.ownerOpenId!, { card: approvalCard(a, n), text: `需要你确认 #${n}：${a.name}。回 y ${n}（这次允许）/ a ${n}（以后都允许）/ n ${n}（拒绝）` });
      if (mid) cards.set(id, mid);
    });
  }

  function onHome(e: HomeEvent) {
    if (e.type === "notice") {
      if (o.ownerOpenId) void serial("notices", () => api.sendToUser(o.ownerOpenId!, out(`[提醒] ${e.text}`)));
      return;
    }
    if (e.type !== "event") return;
    const k = keyStr(e.key);
    const ev = e.event;
    if (ev.type === "inbox/queued" && ev.msgId) {
      const q = queued.get(k) ?? new Map<number, string>();
      q.set(ev.seq, ev.msgId);
      queued.set(k, q);
    } else if (ev.type === "inbox/received") {
      // 收到的消息记在 turn/start 之前：这一轮的记录从第一件收到的消息开始，到 turn/end 发完回复为止
      const t = turns.get(k) ?? { sources: new Set<string>(), text: "" };
      turns.set(k, t);
      t.sources.add(ev.source);
      const msgId = ev.queuedSeq !== undefined ? queued.get(k)?.get(ev.queuedSeq) : undefined;
      if (msgId) queued.get(k)!.delete(ev.queuedSeq!);
      const target = msgId && targets.get(msgId);
      if (target) {
        t.replyTo = target;
        targets.delete(msgId);
      }
    } else if (ev.type === "llm/response") {
      const t = turns.get(k);
      const text = ev.message.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
      if (t && text) t.text = text;
    } else if (ev.type === "turn/end") {
      const t = turns.get(k);
      turns.delete(k);
      if (t?.text) deliver(e.key, t);
    } else if (ev.type === "approval/requested") {
      sendApproval({ key: e.key, seq: ev.seq, name: ev.name, args: ev.args, reason: ev.reason });
    } else if (ev.type === "approval/answered") {
      const id = `${k}#${ev.requestSeq}`;
      for (const [n, a] of numbered) if (keyStr(a.key) === k && a.seq === ev.requestSeq) numbered.delete(n);
      void serial("approvals", async () => {
        const mid = cards.get(id);
        cards.delete(id);
        if (mid) await api.updateCard(mid, textCard(`**${CHOICE_TEXT[ev.choice as keyof typeof CHOICE_TEXT] ?? ev.choice}**`, { title: "需要你确认", template: "grey" }));
      });
    }
  }

  function deliver(key: ThreadKey, t: { replyTo?: { messageId: string; chatId: string }; sources: Set<string>; text: string }) {
    const parts = chunks(t.text);
    if (t.replyTo) {
      const to = t.replyTo;
      void serial(keyStr(key), async () => {
        for (const [i, p] of parts.entries()) await api.reply(i === 0 ? to : { chatId: to.chatId }, out(p));
      });
      return;
    }
    // 主人私聊里，不是主人在终端说的话引起的一轮（定时任务、别的分身来信）：推到主人飞书私聊
    const proactive = [...t.sources].some((s) => s !== "owner");
    if (key.trust.kind === "owner" && key.thread === "owner-dm" && proactive && o.ownerOpenId) {
      const prefix = key.persona === "main" ? "" : `**[${key.persona}]** `;
      void serial(keyStr(key), async () => {
        for (const [i, p] of parts.entries()) await api.sendToUser(o.ownerOpenId!, out(i === 0 ? prefix + p : p));
      });
    }
  }

  let unsub: (() => void) | undefined;
  return {
    onMessage,
    onCardAction,
    /** 开始听一家子的事件；之前就在等的审批补发卡片。 */
    start() {
      unsub = home.subscribe(onHome);
      for (const a of home.pending()) sendApproval(a);
    },
    async stop() {
      unsub?.();
      await Promise.all(chains.values());
    },
  };
}
