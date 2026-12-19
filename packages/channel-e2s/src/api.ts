/**
 * 二元空间（EryuanSpace / e2s）Bot API v1。契约按 YOS lib/e2s/e2s-bot-api.mjs（它按 e2s-server 源码核对过）：
 * - 鉴权 `Authorization: Bearer <botToken>`（bf_… 用户 bot，app_… 应用 bot：只能私聊，群事件服务端不给）。
 * - 收件 `POST /v1/bot/events {event_id, limit, wait}` → `{status:1, results:[…]}`：服务端 hold 的长轮询，event_id 是排他游标，wait 夹到 0–30 秒。
 * - 确认 `POST /v1/bot/events/ack {up_to}`：累计确认（up_to 及以前都删掉）。
 * - 发送 `POST /v1/bot/sendMessage {channel_id, channel_type, payload:{type:1, content}}`；
 *   发文件先上传：≤20MiB `POST /v1/bot/file/upload?type=chat`（multipart，回 {url, name, size}），更大的
 *   `GET /v1/bot/upload/presigned?filename&fileSize` 拿预签名地址 PUT 上去（不带令牌）；再发 payload {type:8, url, name, size}。输入中 `POST /v1/bot/typing`；自身 `GET /v1/bot/agent/profile`。
 * - 老接口 `{status:0, msg}` 表失败，新接口用 HTTP 状态码：两种都按失败抛。
 * - 消息 id 是 int64 雪花 id，超出安全整数：按原文取成字符串（不然同一毫秒的两条会被舍入成同一个 id）。
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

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
  /** 上传一个本地文件、按文件消息发出去，返回消息 id。 */
  sendFile(channelId: string, channelType: number, path: string): Promise<string>;
  typing(channelId: string, channelType: number): Promise<void>;
  /** 本 bot 的 uid；拿不到返回空串。 */
  self(): Promise<string>;
}

const SMALL_UPLOAD = 20 * 1024 * 1024;
const UPLOAD_TIMEOUT = 120_000;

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

  async function upload(path: string): Promise<{ url: string; name: string; size: number }> {
    const name = basename(path);
    const bytes = await readFile(path);
    if (bytes.length <= SMALL_UPLOAD) {
      const form = new FormData();
      form.append("file", new Blob([bytes]), name);
      const r = await f(`${base}/v1/bot/file/upload?type=chat`, { method: "POST", headers: { authorization: `Bearer ${o.token}`, accept: "application/json" }, body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT) });
      const d = (await r.json().catch(() => undefined)) as { msg?: string; url?: string; name?: string; size?: number } | undefined;
      if (!r.ok || !d?.url) throw new E2sError(`二元空间上传 ${name}：HTTP ${r.status}${d?.msg ? ` ${d.msg}` : ""}`, r.ok ? undefined : r.status);
      return { url: String(d.url), name: String(d.name || name), size: Number(d.size ?? bytes.length) };
    }
    const g = await call("GET", `/v1/bot/upload/presigned?${new URLSearchParams({ filename: name, fileSize: String(bytes.length) })}`);
    const put = g?.uploadUrl ?? g?.upload_url;
    const url = g?.downloadUrl ?? g?.download_url;
    if (!put || !url) throw new E2sError(`二元空间上传 ${name}：预签名结果不全`);
    const disposition = g.contentDisposition ?? g.content_disposition;
    const r = await f(String(put), { method: "PUT", headers: { "content-type": String(g.contentType ?? g.content_type ?? "application/octet-stream"), ...(disposition && { "content-disposition": String(disposition) }) }, body: bytes, signal: AbortSignal.timeout(UPLOAD_TIMEOUT) });
    if (!r.ok) throw new E2sError(`二元空间上传 ${name}：PUT HTTP ${r.status}`, r.status);
    return { url: String(url), name, size: bytes.length };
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
    async sendFile(channelId, channelType, path) {
      const u = await upload(path);
      const d = await call("POST", "/v1/bot/sendMessage", { channel_id: channelId, channel_type: channelType, payload: { type: E2S_FILE, url: u.url, name: u.name, size: u.size } });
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
