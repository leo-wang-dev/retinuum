/**
 * 钉钉渠道：钉钉机器人消息 → 公共渠道（@retinuum/channel），公共渠道要发的 → 钉钉接口。
 * 往哪条线、回复给谁、推送、审批都在公共渠道里；这里只管钉钉的收发和解析。
 *
 * 会话编号（公共层的 conversation）：群是 g.<cid>，单聊是 u.<发消息的人>（YOS 一样：单聊按人回，
 * 主动发单聊只认 userid，不认会话 id）。都用 encodeId 换成公共层认的字符，回复时解回钉钉的原 id，
 * 所以重启后补发的回复也知道发到哪。
 *
 * 回复：消息带的 sessionWebhook 还没过期、可信 → 走它（群里 @ 提问的人，YOS 3095dbd）；
 * 没有、过期了、或钉钉明确拒绝 → 机器人 OpenAPI。网络错误不换路重发。文件只走 OpenAPI。
 * 审批：钉钉的互动卡片要先在卡片平台建模板，这里不做，主人私聊里回 y 3 / a 3 / n 3（公共层处理）。
 */
import { createChannel, createInboundQueue, type ChannelMessage, type ChannelOptions } from "@retinuum/channel";
import { DingTalkError, trustedWebhook, type DingTalkApi } from "./api.ts";
import { decodeId, encodeId, parseMessage, type DingTalkRobotMessage } from "./parse.ts";

export interface DingTalkConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerId" | "ownerHint" | "groups"> {
  api: DingTalkApi;
  /** 主人的 userid（钉钉管理后台通讯录里的 UserID）。没设时私聊只回一句怎么设。 */
  ownerStaffId?: string;
  /** 群的 conversationId（钉钉原样，cid…==）→ 分身；没列的群归 main。 */
  groups?: Record<string, string>;
}

/** DINGTALK_GROUPS="cidA==travel,cidB===main"：cid 自己带 =，按最后一个 = 分。 */
export function parseGroups(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split(",")) {
    const p = part.trim();
    const i = p.lastIndexOf("=");
    if (i > 0 && i < p.length - 1) out[p.slice(0, i)] = p.slice(i + 1);
  }
  return out;
}

const MAX_REMEMBERED = 500;
const remember = <V>(m: Map<string, V>, k: string, v: V) => {
  m.delete(k);
  m.set(k, v);
  if (m.size > MAX_REMEMBERED) m.delete(m.keys().next().value!);
};

export function createDingTalkConnector(o: DingTalkConnectorOptions) {
  const { api } = o;
  /** 会话 → 最近一条消息带来的 sessionWebhook（只在内存里：重启后走 OpenAPI）。 */
  const hooks = new Map<string, { url: string; until: number }>();

  const channel = createChannel({
    ...o,
    name: "dingtalk",
    ownerId: o.ownerStaffId === undefined ? undefined : encodeId(o.ownerStaffId),
    ownerHint: (id) => `还没设置主人。是你的话，把 DINGTALK_OWNER_STAFF_ID 设成 ${decodeId(id)} 后重启钉钉连接器。`,
    groups: o.groups && Object.fromEntries(Object.entries(o.groups).map(([cid, p]) => [`g.${encodeId(cid)}`, p])),
    out: {
      maxText: 4000,
      async reply(to, text) {
        const group = to.conversation.startsWith("g.");
        // 群里 @ 提问的人：公共层记在这一轮的消息编号里（重启后补发也有）。sender 是 staffId，
        // 没有 staffId 的（外部联系人）是钉钉内部 id（$:LWCP…），@ 不了
        const asker = group && to.sender ? decodeId(to.sender) : "";
        const at = asker && !asker.startsWith("$:") ? [asker] : [];
        const hook = hooks.get(to.conversation);
        if (hook && Date.now() < hook.until) {
          try {
            return await api.replyWebhook(hook.url, text, at);
          } catch (err) {
            if (!(err instanceof DingTalkError)) throw err; // 网络错误：可能已经发出去了，不换路再发
            hooks.delete(to.conversation);
          }
        }
        const id = decodeId(to.conversation.slice(2));
        await (group ? api.sendToGroup(id, text, at) : api.sendToUser(id, text));
      },
      async toOwner(text) {
        await api.sendToUser(o.ownerStaffId!, text);
      },
      // 文件只能走 OpenAPI（sessionWebhook 带不了文件）
      async sendFile(to, path) {
        if (to === "owner") return api.sendFile({ user: o.ownerStaffId! }, path);
        const id = decodeId(to.conversation.slice(2));
        await api.sendFile(to.conversation.startsWith("g.") ? { group: id } : { user: id }, path);
      },
    },
  });

  async function handle(m: DingTalkRobotMessage): Promise<void> {
    if (typeof m.msgId !== "string" || !m.msgId || typeof m.conversationId !== "string" || !m.conversationId) return;
    // 自己发的不处理
    if (m.chatbotUserId && m.senderId === m.chatbotUserId) return;
    const from = m.senderStaffId || m.senderId;
    if (!from) return;
    const group = m.conversationType === "2";
    const sender = encodeId(from);
    const conversation = group ? `g.${encodeId(m.conversationId)}` : `u.${sender}`;
    const messageId = encodeId(m.msgId);
    const hook = trustedWebhook(m.sessionWebhook);
    if (hook) remember(hooks, conversation, { url: hook, until: Number(m.sessionWebhookExpiredTime) || Date.now() + 10 * 60_000 });
    else if (m.sessionWebhook) o.log?.("sessionWebhook 不是钉钉的地址，不用，回复走 OpenAPI");

    const p = parseMessage(m);
    const msg: ChannelMessage = {
      conversation,
      messageId,
      sender,
      senderName: m.senderNick,
      group,
      groupName: group ? m.conversationTitle : undefined,
      mentioned: p.mentioned,
      text: p.text,
      quote: p.quote,
      files: p.media.map((x) => ({ name: x.name, kind: x.kind, save: (dest: string) => api.download(x.downloadCode, dest) })),
    };
    if (!msg.text && !msg.files?.length) return;
    await channel.receive(msg);
  }

  // Stream 收到就回执：回执之前先落盘（accept 返回前就写好了），交给网关失败的下次启动再投
  const queue = createInboundQueue<DingTalkRobotMessage>({ data: o.data, name: "dingtalk", handle, log: o.log });
  /** 一条机器人消息。返回前已经落盘；返回的 Promise 是交给网关的结果。 */
  const onMessage = (m: DingTalkRobotMessage): Promise<void> => (typeof m.msgId === "string" && m.msgId ? queue.accept(m.msgId, m) : handle(m));

  return {
    onMessage,
    /** 开始听一家子的事件；上次没交给网关的消息再投一遍。 */
    start(): Promise<void> {
      channel.start();
      return queue.replay();
    },
    stop: channel.stop,
  };
}
