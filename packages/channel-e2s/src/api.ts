/**
 * 二元空间（EryuanSpace / e2s）Bot API v1。契约按 YOS lib/e2s/e2s-bot-api.mjs（它按 e2s-server 源码核对过）：
 * - 鉴权 `Authorization: Bearer <botToken>`（bf_… 用户 bot，app_… 应用 bot：只能私聊，群事件服务端不给）。
 * - 收件 `POST /v1/bot/events {event_id, limit, wait}` → `{status:1, results:[…]}`：服务端 hold 的长轮询，event_id 是排他游标，wait 夹到 0–30 秒。
 * - 确认 `POST /v1/bot/events/ack {up_to}`：累计确认（up_to 及以前都删掉）。
 * - 发送 `POST /v1/bot/sendMessage {channel_id, channel_type, payload:{type:1, content}}`；输入中 `POST /v1/bot/typing`；自身 `GET /v1/bot/agent/profile`。
 * - 老接口 `{status:0, msg}` 表失败，新接口用 HTTP 状态码：两种都按失败抛。
 * - 消息 id 是 int64 雪花 id，超出安全整数：按原文取成字符串（不然同一毫秒的两条会被舍入成同一个 id）。
 */

export const E2S_TEXT = 1;
export const E2S_FILE = 8;
export const E2S_RICH_TEXT = 14;

/** 二元空间接口返回了错误（请求到了、被拒了）；status 是 HTTP 状态码（老接口 status:0 时没有）。 */
export class E2sError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface E2sEvent {
  event_id?: number | string;
  event_type?: string;
  message?: { message_id?: unknown; from_uid?: unknown; channel_id?: unknown; channel_type?: unknown; payload?: unknown };
}

export interface E2sApi {
  getEvents(o: { cursor: number; limit?: number; wait?: number; signal?: AbortSignal }): Promise<E2sEvent[]>;
  ack(upTo: number): Promise<void>;
  sendText(channelId: string, channelType: number, text: string): Promise<string>;
  typing(channelId: string, channelType: number): Promise<void>;
  /** 本 bot 的 uid；拿不到返回空串。 */
  self(): Promise<string>;
}

export const parseJsonBig = (text: string): any =>
  (JSON.parse as (t: string, r: (k: string, v: unknown, c?: { source?: string }) => unknown) => unknown)(text, (_k, v, c) =>
    typeof v === "number" && !Number.isSafeInteger(v) && c?.source && /^-?\d+$/.test(c.source) ? c.source : v,
  );

export function createE2sApi(o: { baseUrl: string; token: string; fetch?: typeof fetch; timeoutMs?: number }): E2sApi {
  const base = o.baseUrl.replace(/\/+$/, "");
  const f = o.fetch ?? fetch;

  async function call(method: string, path: string, body?: unknown, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<any> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? o.timeoutMs ?? 20_000);
    const r = await f(base + path, {
      method,
      headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
    const raw = await r.text();
    let data: any;
    try {
      data = raw ? parseJsonBig(raw) : undefined;
    } catch {}
    if (!r.ok) throw new E2sError(`二元空间 ${method} ${path}：HTTP ${r.status}${data?.msg ? ` ${data.msg}` : ""}`, r.status);
    if (data?.status === 0) throw new E2sError(`二元空间 ${method} ${path}：${data.msg ?? "status 0"}`);
    return data;
  }

  return {
    async getEvents({ cursor, limit = 20, wait = 25, signal }) {
      const hold = Math.max(0, Math.min(30, wait));
      // 服务端最坏会多 hold ~10 秒：客户端超时按 wait + 20 秒
      const d = await call("POST", "/v1/bot/events", { event_id: cursor, limit, wait: hold }, { signal, timeoutMs: (hold + 20) * 1000 });
      return Array.isArray(d?.results) ? d.results : [];
    },
    async ack(upTo) {
      await call("POST", "/v1/bot/events/ack", { up_to: upTo });
    },
    async sendText(channelId, channelType, text) {
      const d = await call("POST", "/v1/bot/sendMessage", { channel_id: channelId, channel_type: channelType, payload: { type: E2S_TEXT, content: text } });
      return String(d?.message_id ?? d?.data?.message_id ?? "");
    },
    async typing(channelId, channelType) {
      await call("POST", "/v1/bot/typing", { channel_id: channelId, channel_type: channelType });
    },
    async self() {
      try {
        const d = await call("GET", "/v1/bot/agent/profile");
        return String(d?.uid || d?.robot_id || d?.data?.uid || d?.data?.robot_id || "");
      } catch {
        return "";
      }
    },
  };
}
