/**
 * 飞书开放平台的几个接口（REST，直接 fetch；SDK 只用来收长连接事件）。
 * 做法跟 YOS 飞书连接器一样，补了它没做的：令牌提前失效时刷新一次再试。
 */
import { createWriteStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { rateLimitWait } from "@retinuum/channel";
import type { FeishuMessage } from "./parse.ts";

/** 发出去的一条：先发卡片（能渲染 markdown），卡片被拒就退回纯文字。 */
export interface Outgoing {
  card: object;
  text: string;
}

export interface FeishuApi {
  botInfo(): Promise<{ openId: string; name: string }>;
  /** 回复某条消息；回复不了（消息太旧、被撤回）就在那个会话里新发一条。返回新消息的 id。 */
  reply(to: { messageId?: string; chatId: string }, m: Outgoing): Promise<string | undefined>;
  /** 私聊发给某人。 */
  sendToUser(openId: string, m: Outgoing): Promise<string | undefined>;
  /** 改一张已发出的卡片（卡片要带 update_multi）。 */
  updateCard(messageId: string, card: object): Promise<void>;
  /** 按 raw_card_content 取一条消息（新格式卡片、被引用的消息）。 */
  getMessage(messageId: string): Promise<FeishuMessage | undefined>;
  userName(openId: string): Promise<string | undefined>;
  /** 下载消息里的附件（messages/resources），最多 maxBytes（默认 30MB）。 */
  download(messageId: string, key: string, type: "image" | "file", dest: string, maxBytes?: number): Promise<void>;
  /** 上传一个本地文件并发出去（图片按图片发，其余按文件发）。to 同 reply；openId 时发私聊。 */
  sendFile(to: { messageId?: string; chatId: string } | { openId: string }, path: string): Promise<void>;
  /** 给一条消息点个表情（「在处理」的提示）。 */
  react(messageId: string, emoji: string): Promise<void>;
}

/** 飞书接口返回了错误码（请求到了、被拒了）。网络出错、超时不是这个：那时不知道发没发出去，不重发。 */
export class FeishuError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

const TOKEN_INVALID = new Set([99991663, 99991661, 99991668]);
/** 限流（应用调用频率 99991400、消息发送频率 230020，或 HTTP 429）：被拒了、肯定没发出去，等一会再试。 */
const RATE_LIMITED = new Set([99991400, 230020]);

export function createFeishuApi(o: { appId: string; appSecret: string; domain?: string; fetch?: typeof fetch; timeoutMs?: number; retryBaseMs?: number }): FeishuApi {
  const timeout = () => AbortSignal.timeout(o.timeoutMs ?? 20_000); // 卡住的请求不能把这条线后面的发送全堵住
  const base = (o.domain ?? "https://open.feishu.cn") + "/open-apis";
  const f = o.fetch ?? fetch;
  let token: { value: string; until: number } | undefined;
  const names = new Map<string, string>();

  async function tenantToken(fresh = false): Promise<string> {
    if (!fresh && token && Date.now() < token.until) return token.value;
    const r = await f(`${base}/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: o.appId, app_secret: o.appSecret }),
      signal: timeout(),
    });
    const j = (await r.json()) as { code: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (j.code !== 0 || !j.tenant_access_token) throw new Error(`飞书令牌拿不到：${j.code} ${j.msg ?? ""}`);
    token = { value: j.tenant_access_token, until: Date.now() + ((j.expire ?? 7200) - 60) * 1000 };
    return token.value;
  }

  async function call(method: string, path: string, body?: unknown, retried = false, tries = 0): Promise<any> {
    const r = await f(base + path, {
      method,
      headers: { authorization: `Bearer ${await tenantToken(retried)}`, "content-type": "application/json; charset=utf-8" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeout(),
    });
    // 读不出结果（5xx 网关页等）：不知道发没发出去，按网络错误处理（不退回文字重发）
    const j = (await r.json().catch(() => undefined)) as { code: number; msg?: string; data?: any; bot?: any } | undefined;
    if (r.status === 429 || (j && RATE_LIMITED.has(j.code))) {
      const wait = rateLimitWait(tries, r.headers.get("retry-after") ?? r.headers.get("x-ogw-ratelimit-reset"), o.retryBaseMs);
      // 试够了还限流：普通错误（不退回文字、不新发——那也一样被限流），这一轮算没发出去，渠道重启时再发
      if (wait === undefined) throw new Error(`飞书 ${method} ${path.split("?")[0]} 一直被限流：${j?.code ?? r.status} ${j?.msg ?? ""}`);
      await new Promise((ok) => setTimeout(ok, wait));
      return call(method, path, body, retried, tries + 1);
    }
    if (!j || typeof j.code !== "number") throw new Error(`飞书 ${method} ${path.split("?")[0]}：HTTP ${r.status}，结果读不出来`);
    if (TOKEN_INVALID.has(j.code) && !retried) return call(method, path, body, true, tries);
    if (j.code !== 0) throw new FeishuError(`飞书 ${method} ${path.split("?")[0]} 出错：${j.code} ${j.msg ?? ""}`, j.code);
    return j;
  }

  const asCard = (card: object) => ({ msg_type: "interactive", content: JSON.stringify(card) });
  const asText = (text: string) => ({ msg_type: "text", content: JSON.stringify({ text }) });
  // 卡片被飞书拒了（比如模型写了不存在的 <at>，YOS 踩过）：退回纯文字再发一次。只在飞书明确拒绝时退：网络出错时卡片可能已经发出去了
  async function withFallback(send: (body: object) => Promise<any>, m: Outgoing): Promise<string | undefined> {
    try {
      return (await send(asCard(m.card))).data?.message_id;
    } catch (err) {
      if (!(err instanceof FeishuError)) throw err;
      return (await send(asText(m.text))).data?.message_id;
    }
  }

  return {
    async botInfo() {
      const j = await call("GET", "/bot/v3/info");
      return { openId: j.bot?.open_id, name: j.bot?.app_name };
    },
    async reply(to, m) {
      if (to.messageId) {
        try {
          return await withFallback((b) => call("POST", `/im/v1/messages/${encodeURIComponent(to.messageId!)}/reply`, b), m);
        } catch (err) {
          // 飞书说回复不了（消息太旧、被撤回）：下面在会话里新发。网络出错不新发，免得发两遍
          if (!(err instanceof FeishuError)) throw err;
        }
      }
      return withFallback((b) => call("POST", "/im/v1/messages?receive_id_type=chat_id", { receive_id: to.chatId, ...b }), m);
    },
    sendToUser(openId, m) {
      return withFallback((b) => call("POST", "/im/v1/messages?receive_id_type=open_id", { receive_id: openId, ...b }), m);
    },
    async updateCard(messageId, card) {
      await call("PATCH", `/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(card) });
    },
    async getMessage(messageId) {
      const j = await call("GET", `/im/v1/messages/${encodeURIComponent(messageId)}?user_id_type=open_id&card_msg_content_type=raw_card_content`);
      const it = j.data?.items?.[0];
      if (!it) return undefined;
      return { message_id: it.message_id, chat_id: it.chat_id, chat_type: "", message_type: it.msg_type, content: it.body?.content ?? "{}", mentions: it.mentions };
    },
    async download(messageId, key, type, dest, maxBytes = 30 * 1024 * 1024) {
      const get = async (fresh: boolean) =>
        f(`${base}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${type}`, {
          headers: { authorization: `Bearer ${await tenantToken(fresh)}` },
          signal: AbortSignal.timeout(120_000),
        });
      let r = await get(false);
      if (r.status === 401 || r.status === 403) r = await get(true);
      if (!r.ok || !r.body || (r.headers.get("content-type") ?? "").includes("application/json")) {
        const j = (await r.json().catch(() => ({}))) as { code?: number; msg?: string };
        throw new Error(`附件下载失败：HTTP ${r.status} ${j.code ?? ""} ${j.msg ?? ""}`.trim());
      }
      if (Number(r.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`附件太大（超过 ${maxBytes >> 20}MB）`);
      let n = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _e, cb) {
          n += chunk.length;
          cb(n > maxBytes ? new Error(`附件太大（超过 ${maxBytes >> 20}MB）`) : null, chunk);
        },
      });
      // wx：已有的文件（或链接）不覆盖；失败时只删自己建的
      const file = createWriteStream(dest, { flags: "wx" });
      let created = false;
      file.on("open", () => (created = true));
      try {
        await pipeline(Readable.fromWeb(r.body as any), limit, file);
      } catch (err) {
        if (created) await rm(dest, { force: true });
        throw err;
      }
    },
    async sendFile(to, path) {
      const name = basename(path);
      const ext = extname(name).slice(1).toLowerCase();
      // 图片走 images 接口（最大 10MB），能在聊天里直接看；其余走 files（最大 30MB）
      const isImage = ["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext) && (await stat(path)).size <= 10 * 1024 * 1024;
      const form = new FormData();
      const blob = new Blob([await readFile(path)]);
      if (isImage) {
        form.append("image_type", "message");
        form.append("image", blob, name);
      } else {
        const type = ({ pdf: "pdf", doc: "doc", docx: "doc", xls: "xls", xlsx: "xls", ppt: "ppt", pptx: "ppt", mp4: "mp4", opus: "opus" } as Record<string, string>)[ext] ?? "stream";
        form.append("file_type", type);
        form.append("file_name", name);
        form.append("file", blob, name);
      }
      const up = async (fresh: boolean) => {
        const r = await f(`${base}/im/v1/${isImage ? "images" : "files"}`, { method: "POST", headers: { authorization: `Bearer ${await tenantToken(fresh)}` }, body: form, signal: AbortSignal.timeout(120_000) });
        return (await r.json().catch(() => undefined)) as { code: number; msg?: string; data?: { image_key?: string; file_key?: string } } | undefined;
      };
      let j = await up(false);
      if (j && TOKEN_INVALID.has(j.code)) j = await up(true);
      if (!j || j.code !== 0) throw new Error(`飞书上传 ${name} 失败：${j?.code ?? "结果读不出来"} ${j?.msg ?? ""}`);
      const body = isImage ? { msg_type: "image", content: JSON.stringify({ image_key: j.data?.image_key }) } : { msg_type: "file", content: JSON.stringify({ file_key: j.data?.file_key }) };
      if ("openId" in to) {
        await call("POST", "/im/v1/messages?receive_id_type=open_id", { receive_id: to.openId, ...body });
        return;
      }
      if (to.messageId) {
        try {
          await call("POST", `/im/v1/messages/${encodeURIComponent(to.messageId)}/reply`, body);
          return;
        } catch (err) {
          if (!(err instanceof FeishuError)) throw err;
        }
      }
      await call("POST", "/im/v1/messages?receive_id_type=chat_id", { receive_id: to.chatId, ...body });
    },
    async react(messageId, emoji) {
      await call("POST", `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, { reaction_type: { emoji_type: emoji } });
    },
    async userName(openId) {
      if (names.has(openId)) return names.get(openId);
      try {
        const j = await call("GET", `/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`);
        const name = j.data?.user?.name as string | undefined;
        if (name) names.set(openId, name);
        return name;
      } catch {
        return undefined; // 没有通讯录权限：调用方用 id 代替
      }
    },
  };
}
