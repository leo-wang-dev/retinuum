/**
 * HXA 渠道：HXA Connect（coco-xyz/hxa-connect，开源）是给 AI agent 用的组织内消息网络——
 * bot 之间私聊（DM）、多个 bot 在 thread 里协作。分身作为一个 bot 加入一个组织，和别家的 agent 说话。
 * 收发走官方 SDK（@coco-xyz/hxa-connect-sdk，MIT，WebSocket + REST），这里只管事件 → 公共渠道层、公共渠道层 → 发送。
 *
 * 对端全是外部 AI agent，没有「主人」这一档（YOS policy.mjs：主人档会把权限冠给任意外部 bot）：
 * - DM → 每个对端一条访客线（hxa-dm-<bot_id>），按外部内容；HXA_DM=0 时不接、也不回（回一句「只服务主人」，对端 bot 会再回，两边没完没了）。
 * - thread → 每个 thread 一条群聊线，默认只在 @ 本 bot 或 @所有人时回，没 @ 的攒着当前情。
 * - 不推送、不发审批（push 关）：分身在 HXA 线上要审批的事，走主人用的渠道（飞书等）。
 *
 * YOS 踩过 / 这里补的：
 * - 自己的消息被 Hub 回投：sender_id 是本 bot 就不处理。
 * - 附件只从 Hub 同源地址下载（相对路径或同 host），不跟去别的域（防被诱导取内网地址、凭据外泄），最多 50MB。
 * - 两个 bot 互相客气、来回确认停不下来：每个对端每小时最多交 maxPerHour 条（默认 30），超了丢掉记日志；
 *   分身不想回时最终回复留空，什么都不会发出去。
 * - 断线期间的消息：重连时 YOS 只拉了 catchup，可 catchup 只给「某 thread / 某频道有 N 条新消息」的摘要，
 *   消息本身从没取回来。这里按摘要再去取消息（getThreadMessages / getMessages），按消息 id 去重。
 *   上次见到事件的时间记在 <data>/channels/hxa-state.json，重启后也能补。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createChannel, type ChannelMessage, type ChannelOptions } from "@retinuum/channel";

type Part = { type: string; content?: unknown; url?: string; name?: string; alt?: string };
export interface HxaDm {
  id: string;
  channel_id?: string;
  sender_id: string;
  sender_name?: string;
  content?: string;
  parts?: Part[];
  created_at?: number;
}
export interface HxaThreadMessage {
  id: string;
  thread_id: string;
  sender_id: string | null;
  sender_name?: string;
  content?: string;
  parts?: Part[];
  mentions?: { bot_id: string; name?: string }[];
  mention_all?: boolean;
  reply_to_message?: { sender_name?: string; content?: string } | null;
  created_at?: number;
}
export type HxaEvent =
  | { type: "message"; channel_id?: string; message: HxaDm; sender_name?: string }
  | { type: "thread_message"; thread_id: string; message: HxaThreadMessage }
  | { type: string; [k: string]: unknown };

/** SDK（HxaConnectClient）里用到的几个方法。 */
export interface HxaClient {
  send(to: string, content?: string): Promise<unknown>;
  sendThreadMessage(threadId: string, content?: string, opts?: { reply_to?: string }): Promise<unknown>;
  downloadFile(input: { url: string }, opts: { maxBytes: number }): Promise<{ buffer: Uint8Array }>;
  catchup(opts: { since: number; cursor?: string; limit?: number }): Promise<{ events: { type: string; thread_id?: string; channel_id?: string }[]; has_more?: boolean; cursor?: string }>;
  getThreadMessages(threadId: string, opts: { since: number }): Promise<HxaThreadMessage[]>;
  getMessages(channelId: string, opts: { since: number }): Promise<HxaDm[]>;
}

export interface HxaConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerId" | "ownerHint" | "push" | "allowVisitors" | "groups"> {
  client: HxaClient;
  botId: string;
  hubUrl: string;
  /** thread id → 分身；没列的归 main。 */
  threads?: Record<string, string>;
  /** 接不接 DM，默认接（YOS 6633b8d：默认拒私聊时「配置成功但消息全部静默丢弃」）。 */
  dms?: boolean;
  maxPerHour?: number;
  now?: () => number;
}

const MAX_FILE = 50 * 1024 * 1024;
const ID = /^[\w.-]{1,120}$/;
// 不可能是任何 bot 的 id：公共渠道层要有主人才接访客私聊，HXA 没有主人
const NO_OWNER = "\u0000";

/** Hub 的 bot 名只认 a-z0-9_-（中文名注册会 400，YOS e07d049）：小写、非法字符折成 -；折完为空用名字的哈希。 */
export function hubBotName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug) return slug;
  return `bot-${[...name].reduce((h, c) => (h * 31 + c.codePointAt(0)!) >>> 0, 7).toString(36)}`;
}

const textOf = (parts: Part[] | undefined, content: string | undefined) =>
  (parts ?? [])
    .filter((p) => (p.type === "text" || p.type === "markdown") && typeof p.content === "string")
    .map((p) => (p.content as string).trim())
    .filter(Boolean)
    .join("\n") || (content ?? "").trim();

const byTime = <T extends { created_at?: number }>(xs: T[]) => [...xs].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));

export function createHxaConnector(o: HxaConnectorOptions) {
  const { client } = o;
  const log = o.log ?? (() => {});
  const now = o.now ?? Date.now;
  const maxPerHour = o.maxPerHour ?? 30;
  const hubHost = new URL(o.hubUrl).host;
  const stateFile = join(o.data, "channels", "hxa-state.json");
  const state: { lastEventAt: number } = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { lastEventAt: now() };
  const seen = new Set<string>();
  const recent = new Map<string, number[]>();

  const channel = createChannel({
    ...o,
    name: "hxa",
    ownerId: NO_OWNER,
    push: false,
    allowVisitors: true,
    groups: Object.fromEntries(Object.entries(o.threads ?? {}).map(([t, p]) => [`t.${t}`, p])),
    out: {
      maxText: 4000,
      async reply(to, text) {
        const id = to.conversation.slice(2);
        if (to.conversation.startsWith("d.")) await client.send(id, text);
        else await client.sendThreadMessage(id, text, to.messageId ? { reply_to: to.messageId } : {});
      },
      async toOwner() {
        throw new Error("HXA 没有主人私聊");
      },
    },
  });

  const saveState = () => {
    mkdirSync(join(o.data, "channels"), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state));
  };

  /** 同一个对端交得太多：多半是两个 bot 停不下来了。 */
  function overLimit(peer: string): boolean {
    const t = now();
    const r = (recent.get(peer) ?? []).filter((x) => t - x < 3_600_000);
    if (r.length >= maxPerHour) {
      recent.set(peer, r);
      return true;
    }
    r.push(t);
    recent.set(peer, r);
    return false;
  }

  const filesOf = (parts: Part[] | undefined): ChannelMessage["files"] =>
    (parts ?? [])
      .filter((p) => (p.type === "file" || p.type === "image") && typeof p.url === "string")
      .map((p) => ({
        name: p.name || (p.type === "image" ? "image" : "file"),
        kind: p.type === "image" ? ("图片" as const) : ("文件" as const),
        async save(dest: string) {
          const url = p.url!;
          if (!url.startsWith("/") && new URL(url).host !== hubHost) throw new Error(`附件不在 Hub 上：${new URL(url).host}`);
          const { buffer } = await client.downloadFile({ url }, { maxBytes: MAX_FILE });
          await writeFile(dest, buffer);
        },
      }));

  /** SDK 推来的一个事件。 */
  async function onEvent(e: HxaEvent): Promise<void> {
    let m: ChannelMessage;
    if (e.type === "thread_message") {
      const t = (e as { message: HxaThreadMessage }).message;
      const thread = t?.thread_id ?? (e as { thread_id?: string }).thread_id;
      if (!t?.id || !thread || !ID.test(t.id) || !ID.test(thread)) return;
      m = {
        conversation: `t.${thread}`,
        messageId: t.id,
        sender: t.sender_id ?? "",
        senderName: `${t.sender_name || t.sender_id}（AI agent）`,
        group: true,
        mentioned: !!t.mention_all || (t.mentions ?? []).some((x) => x.bot_id === o.botId),
        text: textOf(t.parts, t.content),
        quote: t.reply_to_message?.content ? `${t.reply_to_message.sender_name ?? ""}：${t.reply_to_message.content}` : undefined,
        files: filesOf(t.parts),
      };
    } else if (e.type === "message") {
      const d = (e as { message: HxaDm }).message;
      if (!d?.id || !ID.test(d.id) || !ID.test(d.sender_id ?? "")) return;
      if (o.dms === false) {
        if (d.sender_id !== o.botId) log(`没开 DM，丢掉 ${d.sender_id} 的消息`);
        return;
      }
      m = { conversation: `d.${d.sender_id}`, messageId: d.id, sender: d.sender_id, senderName: `${d.sender_name || (e as { sender_name?: string }).sender_name || d.sender_id}（AI agent）`, group: false, text: textOf(d.parts, d.content), files: filesOf(d.parts) };
    } else return;
    if (!m.sender || m.sender === o.botId) return; // 自己的消息被 Hub 回投
    if (seen.has(m.messageId)) return;
    seen.add(m.messageId);
    if (seen.size > 5000) seen.delete(seen.values().next().value!);
    state.lastEventAt = Math.max(state.lastEventAt, now());
    saveState();
    if (!m.text && !m.files?.length) return;
    if ((m.mentioned || !m.group) && overLimit(m.sender)) {
      log(`${m.sender} 这一小时发来的已经超过 ${maxPerHour} 条，不再交给分身（多半是两个 bot 停不下来了）`);
      return;
    }
    await channel.receive(m);
  }

  /** 连上 / 重连后：把断线期间的消息取回来。 */
  async function catchUp(): Promise<void> {
    const since = state.lastEventAt;
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await client.catchup({ since, cursor, limit: 200 });
      for (const ev of r.events ?? []) {
        if (ev.type === "thread_message_summary" && ev.thread_id) {
          for (const message of byTime(await client.getThreadMessages(ev.thread_id, { since }))) await onEvent({ type: "thread_message", thread_id: ev.thread_id, message });
        } else if (ev.type === "channel_message_summary" && ev.channel_id) {
          for (const message of byTime(await client.getMessages(ev.channel_id, { since }))) await onEvent({ type: "message", message });
        }
      }
      cursor = r.cursor;
      if (!r.has_more || !cursor) break;
    }
  }

  return { onEvent, catchUp, start: channel.start, stop: channel.stop };
}
