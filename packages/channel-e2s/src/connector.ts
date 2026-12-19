/**
 * 二元空间渠道：长轮询收消息（服务端 hold），累计 ACK；回复、推送、审批都在公共渠道层。
 *
 * 和 e2s-link 互斥：e2s-link 守护进程消费同一个 bot 的同一个事件队列，两边各自累计 ACK，
 * 同一个 bot 上两个一起跑消息会被随机吞掉。用这个渠道前先停掉 e2s-link（pm2 stop e2s-link）。
 *
 * 往哪条线：channel_type 1 是私聊，其余（2 群、3 客服、4 社区、5 话题、6 资讯）都当群——那些地方回复不止一个人看得到。
 * 会话 id 写成 <channel_type>.<channel_id>，回复时据此知道发到哪种频道。
 *
 * YOS 踩过 / 这里改的：
 * - YOS 第一个私聊的人自动成了主人（飞书 302dfb6 修过同样的坑，e2s 没修）：这里主人只认 E2S_OWNER_UID。
 * - 回复发送一次网络抖动就整条丢（YOS 9ebf7c3，燕麦事故）：只在请求肯定没被收下时退避重试（最多 3 次）——
 *   503（服务不可用，没收）和连不上（ECONNREFUSED / 域名解析不了，请求没发出去）。
 *   502、504、连接被重置、超时都不重试：请求可能已经到了服务端、消息已经发出，重试会发两遍（和飞书同一条规矩）；4xx 是永久失败。
 * - 没带 channel_type 的消息丢掉记日志：猜成私聊，群里的话会被当成私聊（回复也按私聊类型发）。
 * - 拿不到自己的 uid 时，群里「有人被 @」就算 @ 了自己（YOS 的取舍：宁可多答一句，不在群里装死），自己发的消息也认不出：
 *   启动时会说。用户 bot 一般拿得到；也可以用 E2S_BOT_UID 指定。
 * - 游标落盘、处理完再 ACK：交给 Home 之后才确认（Home 自己落盘、按消息 id 去重），重启后不丢也不重复回。
 *   一条交不进去就停在它前面：游标只推到它之前、只 ACK 到它之前，下一轮从它重来（后面的排在它后面）；
 *   同一条连着失败 3 次就记日志跳过，免得一条坏消息永远堵住队列。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createChannel, type ChannelOptions } from "@retinuum/channel";
import { E2S_FILE, E2S_RICH_TEXT, E2S_TEXT, E2sError, type E2sApi, type E2sEvent } from "./api.ts";

export interface E2sConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerId" | "ownerHint"> {
  api: E2sApi;
  /** 本 bot 的 uid（拿不到时为空，见上）。 */
  botUid: string;
  /** 主人在二元空间的 uid。 */
  ownerUid?: string;
  retryBackoffMs?: number;
  errorBackoffMs?: number;
}

const normalize = (p: unknown): any => {
  if (typeof p !== "string") return p ?? undefined;
  try {
    return JSON.parse(p);
  } catch {
    return undefined;
  }
};

const richText = (c: unknown): string => {
  const out: string[] = [];
  const walk = (n: any) => {
    if (n == null) return;
    if (typeof n === "string") out.push(n);
    else if (Array.isArray(n)) n.forEach(walk);
    else if (typeof n === "object") {
      if (typeof n.content === "string") out.push(n.content);
      if (Array.isArray(n.children)) n.children.forEach(walk);
    }
  };
  walk(c);
  return out.join("");
};

/** 只取正文；不是文字的给个占位，让分身知道对方发了东西（入站附件还没有下载办法）。 */
export function payloadText(payload: unknown): string {
  const p = normalize(payload);
  if (!p) return "";
  if (p.type === E2S_TEXT) return typeof p.content === "string" ? p.content : String(p.content?.text ?? p.content?.content ?? "");
  if (p.type === E2S_RICH_TEXT) return richText(p.content);
  if (p.type === E2S_FILE) return `[文件 ${p.name ?? ""}（还不能下载）]`;
  return `[${p.type ?? "未知"} 类型消息]`;
}

/** payload.mention = {uids, ais, humans, all}：all / ais（@所有 AI）都算；点名看 uids。 */
export function mentionsBot(payload: unknown, botUid: string): boolean {
  const m = normalize(payload)?.mention;
  if (!m || typeof m !== "object") return false;
  if (m.all === 1 || m.all === true || m.ais === 1 || m.ais === true) return true;
  const uids = Array.isArray(m.uids) ? m.uids.map(String) : [];
  return botUid ? uids.includes(botUid) : uids.length > 0;
}

/** 值得重试：请求肯定没被收下——503，或者根本没发出去（连不上、域名解析不了）。502/504/重置/超时可能已经发出去了。 */
function retryable(err: unknown): boolean {
  if (err instanceof E2sError) return err.status === 503;
  const code = (err as { cause?: { code?: string } })?.cause?.code;
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

const MAX_ATTEMPTS = 3;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
  });

export function createE2sConnector(o: E2sConnectorOptions) {
  const { api } = o;
  const log = o.log ?? (() => {});
  const backoff = o.retryBackoffMs ?? 500;
  const cursorFile = join(o.data, "channels", "e2s-cursor.json");
  let cursor = existsSync(cursorFile) ? Number(JSON.parse(readFileSync(cursorFile, "utf8")).cursor) || 0 : 0;
  // 交不进去的事件：事件 id → 失败了几次（到 MAX_ATTEMPTS 跳过）
  const failures = new Map<number, number>();

  const route = (conversation: string) => {
    const dot = conversation.indexOf(".");
    return { type: Number(conversation.slice(0, dot)), id: conversation.slice(dot + 1) };
  };
  async function send(channelId: string, channelType: number, text: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        await api.sendText(channelId, channelType, text);
        return;
      } catch (err) {
        if (attempt >= 3 || !retryable(err)) throw err;
        log(`发送失败，${backoff}ms 后重试（${attempt}/2）：${err instanceof Error ? err.message : err}`);
        await sleep(backoff * attempt);
      }
    }
  }

  const channel = createChannel({
    ...o,
    name: "e2s",
    ownerId: o.ownerUid,
    ownerHint: (id) => `还没设置主人。是你的话，把 E2S_OWNER_UID 设成 ${id} 后重启二元空间连接器。`,
    out: {
      maxText: 3000,
      async reply(to, text) {
        const r = route(to.conversation);
        await send(r.id, r.type, text);
      },
      async toOwner(text) {
        await send(o.ownerUid!, 1, text);
      },
      // 文件不重试（上传 + 发送两步，哪步超时都可能已经发出去了）
      async sendFile(to, path) {
        const r = to === "owner" ? { id: o.ownerUid!, type: 1 } : route(to.conversation);
        await api.sendFile(r.id, r.type, path);
      },
      async working(to) {
        const r = route(to.conversation);
        await api.typing(r.id, r.type);
      },
    },
  });

  async function onMessage(m: NonNullable<E2sEvent["message"]>) {
    const messageId = String(m.message_id ?? "");
    const sender = String(m.from_uid ?? "");
    const channelId = String(m.channel_id ?? "");
    const channelType = Number(m.channel_type);
    if (!messageId || !sender || !channelId) return;
    if (!Number.isInteger(channelType) || channelType < 1) {
      log(`消息 ${messageId} 没有有效的 channel_type（${String(m.channel_type)}），不知道是私聊还是群，丢掉`);
      return;
    }
    if (o.botUid && sender === o.botUid) return; // 自己发的
    const text = payloadText(m.payload).trim();
    if (!text) return;
    await channel.receive({
      conversation: `${channelType}.${channelId}`,
      messageId,
      sender,
      group: channelType !== 1,
      mentioned: mentionsBot(m.payload, o.botUid),
      text,
    });
  }

  /** 拉一批（服务端 hold 最多 wait 秒），处理完存游标、确认。返回这批有几个事件。 */
  async function pollOnce(signal?: AbortSignal, wait = 25): Promise<number> {
    const events = await api.getEvents({ cursor, wait, signal });
    let last = cursor;
    for (const e of events) {
      const id = Number(e.event_id) || 0;
      try {
        if (e.message) await onMessage(e.message);
        failures.delete(id);
      } catch (err) {
        const n = (failures.get(id) ?? 0) + 1;
        const why = err instanceof Error ? err.message : err;
        if (n < MAX_ATTEMPTS) {
          // 停在这条前面：不推游标、不 ACK 过它，下一轮从它重来
          failures.set(id, n);
          log(`事件 ${id} 处理失败（${n}/${MAX_ATTEMPTS}），下一轮再试：${why}`);
          break;
        }
        failures.delete(id);
        log(`事件 ${id} 连着 ${MAX_ATTEMPTS} 次处理失败，跳过（这条消息丢了）：${why}`);
      }
      if (id > last) last = id;
    }
    if (failures.size > 100) failures.delete(failures.keys().next().value!);
    if (last !== cursor) {
      cursor = last;
      mkdirSync(join(o.data, "channels"), { recursive: true });
      writeFileSync(cursorFile, JSON.stringify({ cursor }));
      await api.ack(cursor).catch((err) => log(`ACK 失败（下一轮会再拿到没确认的，按消息 id 去重）：${err instanceof Error ? err.message : err}`));
    }
    return events.length;
  }

  /** 一直拉，直到 signal 中止。出错隔 errorBackoffMs 再试。 */
  async function run(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await pollOnce(signal);
      } catch (err) {
        if (signal.aborted) return;
        log(`拉消息失败（${o.errorBackoffMs ?? 5000}ms 后重试）：${err instanceof Error ? err.message : err}`);
        await sleep(o.errorBackoffMs ?? 5000, signal);
      }
    }
  }

  return { pollOnce, run, answer: channel.answer, start: channel.start, stop: channel.stop };
}
