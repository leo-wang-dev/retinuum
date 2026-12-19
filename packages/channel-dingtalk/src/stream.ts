/**
 * 钉钉 Stream 模式（不要公网 IP）：POST gateway/connections/open 拿 endpoint + ticket，再连 WebSocket。
 * 没用官方 dingtalk-stream SDK：它带 axios、debug，而且 YOS 用它时得关掉它的自动重连、自己包一层重试和看门狗
 * （lib/dingtalk/dingtalk-stream-client.mjs）。协议本身很小，这里直接写，带上 YOS 的教训：
 * - 机器人消息回执不等处理完：模型干活时间长，不回执钉钉会重推。回执前先交给 onMessage（连接器在那里落盘）。
 * - 拿 endpoint 失败（503、endpoint 是空的、网络错）一直退避重试，不放弃。
 * - 给的 endpoint 是内网地址时再要一次，实在只有内网的才用它。
 * - 连接可能静默断掉：定时 ping，太久没动静就断开重连。
 * - 服务端发 disconnect 时主动断开重连。
 */
import WebSocket from "ws";
import type { DingTalkRobotMessage } from "./parse.ts";

export const ROBOT_TOPIC = "/v1.0/im/bot/messages/get";

/** WebSocket 里用到的那几样（ws 的子集，测试里换成假的）。 */
export interface StreamSocket {
  on(event: "open" | "message" | "close" | "error" | "pong", fn: (...args: any[]) => void): unknown;
  send(data: string): void;
  ping(): void;
  terminate(): void;
}

export interface StreamOptions {
  clientId: string;
  clientSecret: string;
  /** 收到一条机器人消息。在回执之前调：要在返回前把消息存好（返回的 Promise 是处理的结果，不等它）。 */
  onMessage(m: DingTalkRobotMessage): unknown;
  fetch?: typeof fetch;
  socket?: (url: string) => StreamSocket;
  log?: (s: string) => void;
  /** 重连退避起点，默认 1 秒，翻倍到 maxBackoffMs（默认 1 分钟）。 */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** 多久 ping 一次（默认 30 秒）；多久没动静算断了（默认 90 秒）。 */
  pingMs?: number;
  deadMs?: number;
}

const PRIVATE = [/^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^127\./, /^169\.254\./];

export function startStream(o: StreamOptions): { stop(): void } {
  const f = o.fetch ?? fetch;
  const open = o.socket ?? ((url: string) => new WebSocket(url) as unknown as StreamSocket);
  const log = o.log ?? (() => {});
  const base = o.backoffMs ?? 1000;
  let stopped = false;
  let failures = 0;
  let ws: StreamSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const later = (why: string) => {
    if (stopped) return;
    const ms = Math.min(base * 2 ** failures++, o.maxBackoffMs ?? 60_000);
    log(`钉钉 Stream ${why}，${ms}ms 后重连`);
    timer = setTimeout(() => void connect(), ms);
  };

  async function endpoint(): Promise<string> {
    let url = "";
    for (let i = 0; i < 3; i++) {
      const r = await f("https://api.dingtalk.com/v1.0/gateway/connections/open", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ clientId: o.clientId, clientSecret: o.clientSecret, subscriptions: [{ type: "CALLBACK", topic: ROBOT_TOPIC }], ua: "retinuum" }),
        signal: AbortSignal.timeout(20_000),
      });
      const j = (await r.json().catch(() => ({}))) as { endpoint?: string; ticket?: string; code?: string; message?: string };
      if (!r.ok || !j.endpoint || !j.ticket) throw new Error(`拿不到连接地址：HTTP ${r.status} ${j.code ?? ""} ${j.message ?? ""}`.trim());
      url = `${j.endpoint}?ticket=${encodeURIComponent(j.ticket)}`;
      const host = new URL(j.endpoint).hostname;
      if (!PRIVATE.some((p) => p.test(host))) return url;
      log(`钉钉给了内网地址 ${host}，再要一次`);
    }
    return url;
  }

  async function connect() {
    if (stopped) return;
    let url: string;
    try {
      url = await endpoint();
    } catch (err) {
      return later(err instanceof Error ? err.message : String(err));
    }
    if (stopped) return;
    const s = open(url);
    ws = s;
    let last = Date.now();
    let closed = false;
    const send = (x: object) => s.send(JSON.stringify(x));
    s.on("open", () => {
      failures = 0;
      last = Date.now();
      log("钉钉 Stream 已连上");
      clearInterval(watchdog);
      watchdog = setInterval(() => {
        if (Date.now() - last > (o.deadMs ?? 90_000)) return s.terminate();
        try {
          s.ping();
        } catch {
          s.terminate();
        }
      }, o.pingMs ?? 30_000);
    });
    s.on("pong", () => (last = Date.now()));
    s.on("error", (err: Error) => log(`钉钉 Stream 出错：${err?.message ?? err}`));
    s.on("close", (code: number) => {
      if (closed) return;
      closed = true;
      clearInterval(watchdog);
      if (ws === s) ws = undefined;
      later(`断开了（${code}）`);
    });
    s.on("message", (raw: Buffer | string) => {
      last = Date.now();
      let frame: { type?: string; headers?: Record<string, string>; data?: string };
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      const h = frame.headers ?? {};
      if (frame.type === "SYSTEM") {
        if (h.topic === "ping") send({ code: 200, headers: h, message: "OK", data: frame.data });
        else if (h.topic === "disconnect") s.terminate();
        return;
      }
      // 回执不等处理完（处理要等模型，不回执钉钉会重推）；看不懂的也回执，免得一直重推。
      // 但 onMessage 先调：它在返回前把消息落盘（连接器的收件队列），回执之后进程退出也不丢
      const isCallback = frame.type === "CALLBACK";
      const ack = () => send({ code: 200, headers: { contentType: "application/json", messageId: h.messageId }, message: "OK", data: JSON.stringify(isCallback ? { response: null } : { status: "SUCCESS", message: "success" }) });
      if (!isCallback || h.topic !== ROBOT_TOPIC) return ack();
      let m: DingTalkRobotMessage;
      try {
        m = JSON.parse(frame.data ?? "");
      } catch {
        ack();
        return log("钉钉消息读不出来，跳过");
      }
      let handled: Promise<unknown>;
      try {
        handled = Promise.resolve(o.onMessage(m));
      } catch (err) {
        handled = Promise.reject(err);
      }
      ack();
      handled.catch((err) => log(`处理消息出错：${err instanceof Error ? err.message : err}`));
    });
  }

  void connect();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      ws?.terminate();
    },
  };
}
