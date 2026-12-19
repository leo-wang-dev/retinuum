/**
 * 企业微信智能机器人的长连接（aibot WebSocket）：订阅、心跳、断线重连、按 req_id 等回执。
 * 帧都是 { cmd, headers: { req_id }, body }；回执是没有 cmd、带同一个 req_id 和 errcode 的帧。
 * 协议照企微官方 @wecom/aibot-node-sdk 和 YOS 的 wecom-websocket.mjs；只留收发消息要的部分。
 * - 同一个 bot 只能有一条长连接：新连接上来时服务端给旧的发 disconnected_event 再断开，这时不重连
 *   （重连会把新的挤掉，两边来回踢）。
 * - 同一个 req_id 的回复排队发：回执只认 req_id，同时发两条分不清是谁的回执。
 */
import { randomUUID } from "node:crypto";
import { rateLimitWait } from "@retinuum/channel";

/** 浏览器式 WebSocket 的这几样（Node 22 自带的 WebSocket 就是；测试里换成假的）。 */
export interface WsLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: any) => void): void;
}

export interface WecomFrame {
  cmd?: string;
  headers: { req_id: string; [k: string]: unknown };
  body?: any;
  errcode?: number;
  errmsg?: string;
}

/** 企微明确拒绝了（回执 errcode 不是 0）。超时、断线不是这个：那时不知道发没发出去，不重发。 */
export class WecomError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

export interface WecomSocketOptions {
  botId: string;
  secret: string;
  url?: string;
  WebSocket?: new (url: string) => WsLike;
  /** 收到的消息和事件（aibot_msg_callback / aibot_event_callback）。 */
  onFrame(frame: WecomFrame): void;
  /** 订阅成功了（第一次连上和每次重连上都调）：断线期间没发出去的可以补发了。 */
  onReady?(): void;
  /** 被新连接挤下线了（不会再重连）。 */
  onReplaced?(): void;
  log?: (s: string) => void;
  timeoutMs?: number;
  heartbeatMs?: number;
  reconnectMs?: { min: number; max: number };
  /** 被限流后第一次等多久再试（默认 1 秒，之后翻倍，最多试 3 次）。 */
  rateLimitBaseMs?: number;
}

export interface WecomSocket {
  /** 连上并订阅成功。第一次订阅被拒（bot id / secret 不对）就报错，不再重连。 */
  connect(): Promise<void>;
  /** 发一个命令帧，等回执。reqId 不给就新编一个（主动发送、上传）；回复某条消息时用那条消息的 req_id。 */
  request(cmd: string, body: object, reqId?: string): Promise<WecomFrame>;
  close(): void;
}

const OPEN = 1;
/** 企微的限流错误码（接口调用超过限制、并发超过限制）：被拒了，肯定没发出去，可以等一会再试。 */
const RATE_LIMITED = new Set([45009, 45033]);

export function createWecomSocket(o: WecomSocketOptions): WecomSocket {
  const Ws = o.WebSocket ?? (globalThis.WebSocket as unknown as new (url: string) => WsLike);
  const url = o.url ?? "wss://openws.work.weixin.qq.com";
  const log = o.log ?? (() => {});
  const timeoutMs = o.timeoutMs ?? 10_000;
  const heartbeatMs = o.heartbeatMs ?? 30_000;
  const backoff = o.reconnectMs ?? { min: 1000, max: 30_000 };
  const pending = new Map<string, { resolve(f: WecomFrame): void; reject(e: Error): void; timer: NodeJS.Timeout; cmd: string }>();
  const queues = new Map<string, Promise<unknown>>();
  let ws: WsLike | undefined;
  let authed = false;
  let stopped = false;
  let delay = backoff.min;
  let missed = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let first: { resolve(): void; reject(e: Error): void } | undefined;

  const failAll = (why: string) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`企微 ${p.cmd}：${why}`));
      pending.delete(id);
    }
  };

  /** 这条连接没了（close 事件，或心跳判定死了）：等着的请求失败，排重连。同一条只处理一次。 */
  function dropped(sock: WsLike) {
    if (ws !== sock) return;
    ws = undefined;
    authed = false;
    clearInterval(heartbeat);
    failAll("连接断开");
    if (stopped || retry) return;
    log(`长连接断开，${Math.round(delay / 1000)} 秒后重连`);
    retry = setTimeout(() => {
      retry = undefined;
      delay = Math.min(delay * 2, backoff.max);
      open();
    }, delay);
    retry.unref?.();
  }

  function open() {
    if (stopped) return;
    const sock = new Ws(url);
    ws = sock;
    const subId = `aibot_subscribe_${randomUUID()}`;
    sock.addEventListener("open", () => sock.send(JSON.stringify({ cmd: "aibot_subscribe", headers: { req_id: subId }, body: { bot_id: o.botId, secret: o.secret } })));
    sock.addEventListener("error", (ev) => log(`长连接出错：${ev?.message ?? ev?.error?.message ?? "未知"}`));
    sock.addEventListener("close", () => dropped(sock));
    sock.addEventListener("message", (ev) => {
      if (ws !== sock) return; // 已经判定死了、换了新连接的那条
      let f: WecomFrame;
      try {
        f = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      } catch {
        return;
      }
      const id = f.headers?.req_id ?? "";
      if (f.cmd === "aibot_msg_callback" || f.cmd === "aibot_event_callback") {
        if (f.body?.event?.eventtype === "disconnected_event") {
          log("同一个机器人在别处连上了，这条连接被挤下线，不再重连");
          stopped = true;
          failAll("被新连接挤下线");
          clearInterval(heartbeat);
          sock.close();
          o.onReplaced?.();
          return;
        }
        o.onFrame(f);
        return;
      }
      if (id === subId) {
        if (f.errcode !== 0) {
          const err = new WecomError(`企微订阅被拒：${f.errcode} ${f.errmsg ?? ""}`.trim(), f.errcode ?? -1);
          log(err.message);
          if (first) {
            // 第一次就被拒：凭证不对，重连也没用
            stopped = true;
            first.reject(err);
            first = undefined;
          }
          sock.close();
          return;
        }
        authed = true;
        delay = backoff.min;
        missed = 0;
        clearInterval(heartbeat);
        heartbeat = setInterval(() => {
          // 连着两次心跳没回执：连接已经死了。半开的 TCP 上 close 事件可能很久才来，不等它，直接走重连
          if (missed >= 2) {
            log("连着两次心跳没回执，重连");
            dropped(sock);
            return sock.close();
          }
          missed++;
          try {
            sock.send(JSON.stringify({ cmd: "ping", headers: { req_id: `ping_${randomUUID()}` } }));
          } catch {}
        }, heartbeatMs);
        heartbeat.unref?.();
        first?.resolve();
        first = undefined;
        o.onReady?.();
        return;
      }
      if (id.startsWith("ping_")) {
        missed = 0;
        return;
      }
      const p = pending.get(id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(id);
      const code = f.errcode ?? f.body?.code ?? 0;
      if (code === 0) p.resolve(f);
      else p.reject(new WecomError(`企微 ${p.cmd} 被拒：${code} ${f.errmsg ?? f.body?.msg ?? ""}`.trim(), code));
    });
  }

  function sendAndWait(cmd: string, body: object, reqId: string): Promise<WecomFrame> {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== OPEN || !authed) return reject(new Error(`企微 ${cmd}：长连接没连上`));
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`企微 ${cmd}：${timeoutMs / 1000} 秒没回执`));
      }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer, cmd });
      try {
        ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  return {
    connect() {
      stopped = false;
      return new Promise<void>((resolve, reject) => {
        first = { resolve, reject };
        open();
      });
    },
    request(cmd, body, reqId = `${cmd}_${randomUUID()}`) {
      const prev = queues.get(reqId) ?? Promise.resolve();
      const attempt = async (tries: number): Promise<WecomFrame> => {
        try {
          return await sendAndWait(cmd, body, reqId);
        } catch (err) {
          const wait = err instanceof WecomError && RATE_LIMITED.has(err.code) ? rateLimitWait(tries, null, o.rateLimitBaseMs) : undefined;
          if (wait === undefined) throw err;
          log(`企微 ${cmd} 被限流，${wait}ms 后再试`);
          await new Promise((r) => setTimeout(r, wait));
          return attempt(tries + 1);
        }
      };
      const next = prev.catch(() => {}).then(() => attempt(0));
      queues.set(reqId, next);
      void next
        .finally(() => {
          if (queues.get(reqId) === next) queues.delete(reqId);
        })
        .catch(() => {});
      return next;
    },
    close() {
      stopped = true;
      clearInterval(heartbeat);
      clearTimeout(retry);
      failAll("已关闭");
      ws?.close(1000, "shutdown");
    },
  };
}
