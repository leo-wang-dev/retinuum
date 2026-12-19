/**
 * 个人微信渠道：iLink 消息 → 公共渠道（@retinuum/channel），公共渠道要发的 → sendmessage。
 * 往哪条线、回复给谁、推送、审批（文字 y 3）都在公共渠道里；这里只管微信自己的三件事：
 *
 * - context_token：每个人发来的消息带一个，回他时带上。存盘（0600），重启后还能回；晚到的旧批次不覆盖新的。
 * - 额度：平台每收到对方一条消息，只放行大约 10 条回复（YOS 12-10 实测，第 11 条返回 -2）。
 *   一段话、一张卡都算一条。所以：长回复先切好，超出额度的部分不发，最后一条末尾说明还剩几段；
 *   剩下的（和被 -2 拒掉的）记下来，等这个人下一条消息来了再发。
 * - 发送失败绝不原地重发：-2、网络错误都把这一段和后面的记下来，等对方的下一条消息（YOS 12-10：补投账本
 *   每分钟从头重发整条回复，一晚上 478 遍）。网络错误那一段可能已经发出去了，最多重一段。
 * - 没发出去的归这里管，不往外报错：公共层只在回复报错时才在渠道重启后整条重发，那会把已送达的几段再发一遍。
 * - 欠着的没补完之前，新回复排在后面，不插队。
 * - 文件（send_file）和文字一样：一个文件算一条额度，跟在这一轮的文字后面、进同一个队；没发出去的记路径，补发时重新上传。
 *   本地文件已经读不了（删了、太大）时换成一句说明照常发，不堵住后面的。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { chunks, createChannel, type ChannelMessage, type ChannelOptions } from "@retinuum/channel";
import { WechatError, WechatFileError, type WechatApi } from "./api.ts";
import { parseMessage } from "./parse.ts";

export interface WechatConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerId" | "ownerHint" | "groups" | "listedGroupsOnly" | "requireMention"> {
  api: WechatApi;
  /** 主人：扫码登录的那个人（登录结果里的 ilink_user_id）。 */
  ownerId: string;
  /** 对方每发一条，最多回几条，默认 10。 */
  quota?: number;
}

/** 一条微信消息最多多少字（YOS 也按 4000 切）。留出末尾说明的位置。 */
const MAX_TEXT = 3900;
/** 记下没发出去的，每人最多这么多段；带过 3 次对方的消息还发不出去就不要了。 */
const MAX_OWED = 30;
const MAX_TRIES = 3;

interface Store {
  tokens: Record<string, { token: string; seq?: number }>;
  owed: Record<string, Item[]>;
}
/** 要发的一条：一段文字，或一个文件（路径）。 */
type Item = { text: string; file?: undefined; tries: number } | { file: string; text?: undefined; tries: number };

export function createWechatConnector(o: WechatConnectorOptions) {
  const { api } = o;
  const log = o.log ?? (() => {});
  const quota = o.quota ?? 10;
  const dir = join(o.data, "channels", "wechat");
  const file = join(dir, "state.json");
  const store: Store = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { tokens: {}, owed: {} };
  // context_token 能拿来给这个人发消息：和登录凭证一样只给自己看
  const save = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, JSON.stringify(store), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  /** 这个人还能收几条；不知道（重启后对方还没说话）时不拦，由平台决定。 */
  const left = new Map<string, number>();
  const seen = new Set<string>();
  const inbound = new Map<string, Promise<void>>();
  const typing = new Map<string, { ticket: string; timer: NodeJS.Timeout; stop: NodeJS.Timeout }>();
  const tickets = new Map<string, { ticket: string; until: number }>();

  function owe(user: string, items: Item[]) {
    if (!items.length) return;
    const list = [...(store.owed[user] ?? []), ...items];
    if (list.length > MAX_OWED) log(`给 ${user} 没发出去的太多，丢掉最早的 ${list.length - MAX_OWED} 段`);
    store.owed[user] = list.slice(-MAX_OWED);
    save();
  }

  /** 按额度按顺序发。额度用完或发失败：这一段和后面的记下来（排在欠着的后面），不重试、不往外抛。 */
  async function sendAll(user: string, items: Item[]): Promise<void> {
    if (store.owed[user]?.length) return owe(user, items); // 前面还欠着：不插队
    for (const [i, item] of items.entries()) {
      const n = left.get(user);
      if (n !== undefined && n <= 0) {
        log(`微信额度用完了：${items.length - i} 段等 ${user} 下一条消息再发`);
        return owe(user, items.slice(i));
      }
      try {
        const token = store.tokens[user]?.token;
        await (item.file !== undefined ? api.sendFile(user, item.file, token) : api.sendText(user, item.text, token));
      } catch (err) {
        // 本地文件发不了（还没碰平台、不占额度）：换成一句说明，接着发后面的
        if (err instanceof WechatFileError && item.file !== undefined) {
          log(`给 ${user} 的文件发不了：${err.message}`);
          return sendAll(user, [{ text: `（文件 ${basename(item.file)} 没发出去：${err.message}）`, tries: item.tries }, ...items.slice(i + 1)]);
        }
        const refused = err instanceof WechatError && err.code === -2;
        if (refused) left.set(user, 0);
        log(`${refused ? "微信拒发（-2，会话过期或额度用完）" : `微信发送出错（${err instanceof Error ? err.message : err}）`}：${items.length - i} 段等 ${user} 下一条消息再发`);
        return owe(user, items.slice(i));
      }
      if (n !== undefined) left.set(user, n - 1);
    }
  }

  /** 一段回复：切好；超出额度的部分记下来，能发的最后一段末尾说明还有几段。 */
  async function send(user: string, text: string) {
    await stopTyping(user);
    const parts = chunks(text, MAX_TEXT);
    const n = left.get(user);
    // 剩下的由 sendAll 在额度用完时按顺序记下（先记的话，前面被拒的几段会排到它们后面）
    if (n !== undefined && n > 0 && parts.length > n) parts[n - 1] += `\n（微信限制，后面还有 ${parts.length - n} 段，回我一句接着发）`;
    await sendAll(user, parts.map((t) => ({ text: t, tries: 0 })));
  }

  async function startTyping(user: string) {
    await stopTyping(user);
    let t = tickets.get(user);
    if (!t || Date.now() > t.until) {
      const ticket = await api.typingTicket(user, store.tokens[user]?.token);
      if (!ticket) return;
      t = { ticket, until: Date.now() + 23 * 3600_000 };
      tickets.set(user, t);
    }
    const ticket = t.ticket;
    await api.sendTyping(user, ticket, true);
    // 「对方正在输入」几秒就消失：每 5 秒续一次，最多 2 分钟（YOS typing.mjs）
    const timer = setInterval(() => void api.sendTyping(user, ticket, true).catch(() => {}), 5000);
    const stop = setTimeout(() => void stopTyping(user), 2 * 60_000);
    timer.unref?.();
    stop.unref?.();
    typing.set(user, { ticket, timer, stop });
  }

  async function stopTyping(user: string) {
    const t = typing.get(user);
    if (!t) return;
    typing.delete(user);
    clearInterval(t.timer);
    clearTimeout(t.stop);
    await api.sendTyping(user, t.ticket, false).catch(() => {});
  }

  const channel = createChannel({
    ...o,
    name: "wechat",
    ownerId: o.ownerId,
    out: {
      maxText: Number.MAX_SAFE_INTEGER, // 这里自己切：要按额度合计
      async reply(to, text) {
        await send(to.conversation, text);
      },
      async toOwner(text) {
        // 主动推送：带主人最近的 context_token 发；平台不放行（-2）就等主人下一条消息时补上
        await send(o.ownerId, text);
      },
      async sendFile(to, path) {
        // 公共层在这一轮的文字之后逐个调：进同一个队，额度、补发、不插队都和文字一样
        const user = to === "owner" ? o.ownerId : to.conversation;
        await stopTyping(user);
        await sendAll(user, [{ file: path, tries: 0 }]);
      },
      async working(to) {
        await startTyping(to.conversation);
      },
    },
  });

  async function handle(raw: any) {
    const p = parseMessage(raw);
    if (!p) return;
    const user = p.from;
    if (seen.has(`${user}:${p.messageId}`)) return; // 平台重推：不重置额度、不重发欠的（收件箱也会按编号去重）
    seen.add(`${user}:${p.messageId}`);
    if (seen.size > 2000) seen.delete(seen.values().next().value!);
    const old = store.tokens[user];
    if (p.contextToken && !(old?.seq !== undefined && p.seq !== undefined && p.seq < old.seq)) {
      store.tokens[user] = { token: p.contextToken, seq: p.seq ?? old?.seq };
      save();
    }
    // 对方说话了：额度重新算；先补上次没发出去的
    left.set(user, quota);
    const owed = store.owed[user];
    if (owed?.length) {
      delete store.owed[user];
      save();
      const keep = owed.map((x) => ({ ...x, tries: x.tries + 1 })).filter((x) => x.tries <= MAX_TRIES);
      if (keep.length < owed.length) log(`给 ${user} 的 ${owed.length - keep.length} 段试了 ${MAX_TRIES} 次没发出去，不要了`);
      await sendAll(user, keep);
    }
    const msg: ChannelMessage = {
      conversation: user,
      messageId: p.messageId,
      sender: user,
      group: false,
      text: p.text,
      quote: p.quote,
      files: p.media.map((m) => ({ name: m.name, kind: m.kind, save: (dest: string) => api.download(m.media, dest) })),
    };
    if (!msg.text && !msg.files?.length) return;
    await channel.receive(msg);
  }

  /** 收到一条：同一个人的消息排队处理（YOS 2f63894：并发处理时出错整条静默丢、还会乱序）。 */
  function onMessage(raw: any): Promise<void> {
    const key = String(raw?.from_user_id ?? "");
    const next = (inbound.get(key) ?? Promise.resolve()).then(() => handle(raw)).catch((err) => log(`处理消息出错：${err instanceof Error ? err.message : err}`));
    inbound.set(key, next);
    void next.then(() => inbound.get(key) === next && inbound.delete(key));
    return next;
  }

  return {
    onMessage,
    start: channel.start,
    async stop() {
      for (const user of [...typing.keys()]) await stopTyping(user);
      await Promise.all(inbound.values());
      await channel.stop();
    },
  };
}

/** 长轮询收消息，直到 signal 停。游标存盘：处理完一批再记，重启后接着收（重复的由收件箱按编号去重）。 */
export async function pollUpdates(o: { api: WechatApi; data: string; onMessage: (m: any) => Promise<void>; signal: AbortSignal; log?: (s: string) => void; sleep?: (ms: number, signal: AbortSignal) => Promise<void> }) {
  const log = o.log ?? (() => {});
  const sleep = o.sleep ?? ((ms, signal) => new Promise<void>((r) => (signal.addEventListener("abort", () => r(), { once: true }), setTimeout(r, ms).unref?.())));
  const dir = join(o.data, "channels", "wechat");
  const file = join(dir, "cursor.json");
  let cursor: string = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).cursor ?? "" : "";
  let failures = 0;
  while (!o.signal.aborted) {
    try {
      const r = await o.api.getUpdates(cursor, o.signal);
      failures = 0;
      await Promise.all(r.msgs.map((m) => o.onMessage(m)));
      if (r.cursor && r.cursor !== cursor) {
        cursor = r.cursor;
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify({ cursor }), { mode: 0o600 });
      }
    } catch (err) {
      if (o.signal.aborted) break;
      if (err instanceof WechatError && err.code === -14) {
        // 登录失效：有时过一阵自己恢复（YOS 三振前会先等），5 分钟后再试；一直这样就要重新扫码
        log("微信登录失效（-14），5 分钟后再试；一直这样就重新 pnpm wechat login");
        await sleep(5 * 60_000, o.signal);
        continue;
      }
      failures++;
      log(`收消息出错：${err instanceof Error ? err.message : err}`);
      await sleep(failures >= 3 ? 30_000 : 2_000, o.signal);
      if (failures >= 3) failures = 0;
    }
  }
}
