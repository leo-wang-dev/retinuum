/**
 * 钉钉开放平台的几个接口（直接 fetch）。参照 YOS lib/dingtalk/dingtalk-api.mjs 和它踩过的坑：
 * - 回复优先走消息自带的 sessionWebhook（不占机器人主动发消息的额度），只信 https *.dingtalk.com（YOS 3095dbd，防 SSRF）。
 * - 附件：messageFiles/download 换出签名地址再下载；地址是 http 的、在钉钉自己的 OSS 桶上（YOS 5abacab、a62934a），
 *   只放行钉钉的域名和那个桶（不放宽到整个 region），重定向每一跳都查，有大小上限和超时。
 * - 补了 YOS 没做的：令牌被拒（401）刷新一次再试；只有钉钉明确拒绝（DingTalkError）时调用方才换路重发，网络错误不重发；
 *   单聊 batchSend 返回 200 但把人列进 invalidStaffIdList / flowControlledStaffIdList 也算拒绝。
 * - 发文件（YOS sendMedia）：oapi media/upload 换 media_id，再用机器人 OpenAPI 发 sampleImageMsg / sampleFile。
 *   sessionWebhook 带不了文件。上传每类最多 20MB，超了先拒、不上传。
 */
import { createWriteStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { rateLimitWait } from "@retinuum/channel";

export interface DingTalkApi {
  /** 换一次令牌（启动时确认凭证对不对）。 */
  checkAuth(): Promise<void>;
  /** 用消息带来的 sessionWebhook 回到那个会话；群里可以 @ 提问的人。 */
  replyWebhook(url: string, text: string, atUserIds?: string[]): Promise<void>;
  /** 机器人往群里发（openConversationId 就是消息里的 conversationId）。 */
  sendToGroup(openConversationId: string, text: string, atUserIds?: string[]): Promise<void>;
  /** 机器人单聊发给某人（userid / staffId）。 */
  sendToUser(userId: string, text: string): Promise<void>;
  /** 机器人把文件发到群或某人：图片按图片发（聊天里直接看），其余按文件发。 */
  sendFile(to: { group: string } | { user: string }, path: string): Promise<void>;
  /** 下载消息里的附件，最多 maxBytes（默认 20MB）。 */
  download(downloadCode: string, dest: string, maxBytes?: number): Promise<void>;
}

/** 钉钉明确拒绝了（请求到了、返回了错误码）。网络出错、超时、读不出结果不是这个：那时不知道发没发出去。 */
export class DingTalkError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const API = "https://api.dingtalk.com";
/** 限流：新接口 HTTP 429 / QpsLimit…，sessionWebhook 的 410100（发太快）、130101（每分钟超 20 条）。被拒了、肯定没发出去，等一会再试。 */
const isRateLimited = (status: number, code?: string | number) => status === 429 || /QpsLimit|Throttl/i.test(String(code ?? "")) || code === 410100 || code === 130101;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const DOWNLOAD_HOSTS = ["lippi-space-zjk.oss-cn-zhangjiakou.aliyuncs.com"];
const isDingTalkHost = (h: string) => h === "dingtalk.com" || h.endsWith(".dingtalk.com");

/** sessionWebhook 可信才用：https、*.dingtalk.com、不带账号密码、不用别的端口。 */
export function trustedWebhook(v: unknown): string | undefined {
  let u: URL;
  try {
    u = new URL(String(v ?? ""));
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") || !isDingTalkHost(u.hostname.toLowerCase())) return undefined;
  return u.toString();
}

/** 通知栏、会话列表里显示的标题：第一行去掉 markdown 符号。 */
const titleOf = (text: string) => text.split("\n").find((l) => l.trim())?.replace(/[#*>`_~\[\]()!|-]/g, "").trim().slice(0, 30) || "消息";
const markdown = (text: string) => ({ title: titleOf(text), text });

export function createDingTalkApi(o: { clientId: string; clientSecret: string; robotCode: string; fetch?: typeof fetch; timeoutMs?: number; retryBaseMs?: number }): DingTalkApi {
  const f = o.fetch ?? fetch;
  const timeout = () => AbortSignal.timeout(o.timeoutMs ?? 20_000);
  let token: { value: string; until: number } | undefined;

  async function accessToken(fresh = false): Promise<string> {
    if (!fresh && token && Date.now() < token.until) return token.value;
    const r = await f(`${API}/v1.0/oauth2/accessToken`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appKey: o.clientId, appSecret: o.clientSecret }), signal: timeout() });
    const j = (await r.json().catch(() => ({}))) as { accessToken?: string; expireIn?: number; code?: string; message?: string };
    if (!r.ok || !j.accessToken) throw new Error(`钉钉令牌拿不到：HTTP ${r.status} ${j.code ?? ""} ${j.message ?? ""}`.trim());
    token = { value: j.accessToken, until: Date.now() + ((j.expireIn ?? 7200) - 60) * 1000 };
    return token.value;
  }

  /** 被限流了：等一会（有 Retry-After 照它），返回 true 再试；试够了抛普通错误（不换路重发，这一轮算没发出去）。 */
  async function waitRateLimit(what: string, tries: number, r: Response, code?: string | number): Promise<true> {
    const wait = rateLimitWait(tries, r.headers.get("retry-after"), o.retryBaseMs);
    if (wait === undefined) throw new Error(`钉钉 ${what} 一直被限流：${code ?? r.status}`);
    await sleep(wait);
    return true;
  }

  async function call(path: string, body: unknown, retried = false, tries = 0): Promise<any> {
    const r = await f(API + path, { method: "POST", headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": await accessToken(retried) }, body: JSON.stringify(body), signal: timeout() });
    if (r.status === 401 && !retried) return call(path, body, true, tries);
    const j = (await r.json().catch(() => undefined)) as { code?: string; message?: string } | undefined;
    if (isRateLimited(r.status, j?.code) && (await waitRateLimit(path, tries, r, j?.code))) return call(path, body, retried, tries + 1);
    // 4xx 带错误码：钉钉明确拒绝。5xx、读不出：不知道发没发出去
    if (r.status >= 400 && r.status < 500 && j?.code) throw new DingTalkError(`钉钉 ${path} 出错：${j.code} ${j.message ?? ""}`, j.code);
    if (!r.ok || !j) throw new Error(`钉钉 ${path}：HTTP ${r.status}，结果读不出来`);
    return j;
  }

  const robotSend = (path: string, target: object, text: string, extra: object = {}) => robot(path, target, "sampleMarkdown", { ...markdown(text), ...extra });
  const robot = (path: string, target: object, msgKey: string, msgParam: object) => call(path, { robotCode: o.robotCode, ...target, msgKey, msgParam: JSON.stringify(msgParam) });
  const toUser = async (userId: string, msgKey: string, msgParam: object) => {
    const j = await robot("/v1.0/robot/oToMessages/batchSend", { userIds: [userId] }, msgKey, msgParam);
    for (const k of ["invalidStaffIdList", "flowControlledStaffIdList"] as const)
      if (Array.isArray(j[k]) && j[k].includes(userId)) throw new DingTalkError(`钉钉单聊没发出去：${userId} 在 ${k} 里`, k);
  };

  /** oapi 老接口：令牌放 query，结果是 errcode。令牌失效（40014/42001/88）刷新一次。 */
  async function upload(type: "image" | "file", name: string, data: Blob, retried = false): Promise<string> {
    const form = new FormData();
    form.append("media", data, name);
    const url = `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(await accessToken(retried))}&type=${type}`;
    const r = await f(url, { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
    const j = (await r.json().catch(() => undefined)) as { errcode?: number; errmsg?: string; media_id?: string } | undefined;
    if (!j || typeof j.errcode !== "number") throw new Error(`钉钉上传 ${name}：HTTP ${r.status}，结果读不出来`);
    if ([40014, 42001, 88].includes(j.errcode) && !retried) return upload(type, name, data, true);
    if (j.errcode !== 0 || !j.media_id) throw new DingTalkError(`钉钉上传 ${name} 被拒：${j.errcode} ${j.errmsg ?? ""}`, String(j.errcode));
    return j.media_id;
  }

  async function fetchGuarded(url: string): Promise<Response> {
    for (let hop = 0; hop < 4; hop++) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        throw new Error("附件下载地址不对");
      }
      const host = u.hostname.toLowerCase();
      if (!isDingTalkHost(host) && !DOWNLOAD_HOSTS.includes(host)) throw new Error(`附件下载地址不在钉钉的域名里：${host}`);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`附件下载地址协议不对：${u.protocol}`);
      const r = await f(u.toString(), { redirect: "manual", signal: AbortSignal.timeout(120_000) });
      const next = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
      if (!next) return r;
      url = new URL(next, u).toString();
    }
    throw new Error("附件下载重定向太多次");
  }

  return {
    async checkAuth() {
      await accessToken(true);
    },
    async replyWebhook(url, text, atUserIds = []) {
      for (let tries = 0; ; tries++) {
        const r = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "markdown", markdown: markdown(text), at: { atUserIds, isAtAll: false } }), signal: timeout() });
        const j = (await r.json().catch(() => undefined)) as { errcode?: number; errmsg?: string } | undefined;
        if (isRateLimited(r.status, j?.errcode) && (await waitRateLimit("sessionWebhook", tries, r, j?.errcode))) continue;
        if (!j || typeof j.errcode !== "number") throw new Error(`钉钉 sessionWebhook：HTTP ${r.status}，结果读不出来`);
        if (j.errcode !== 0) throw new DingTalkError(`钉钉 sessionWebhook 出错：${j.errcode} ${j.errmsg ?? ""}`, String(j.errcode));
        return;
      }
    },
    async sendToGroup(openConversationId, text, atUserIds = []) {
      await robotSend("/v1.0/robot/groupMessages/send", { openConversationId }, text, atUserIds.length ? { at: { atUserIds } } : {});
    },
    async sendToUser(userId, text) {
      await toUser(userId, "sampleMarkdown", markdown(text));
    },
    async sendFile(to, path) {
      const name = basename(path);
      const ext = extname(name).slice(1).toLowerCase();
      if ((await stat(path)).size > 20 * 1024 * 1024) throw new Error(`${name} 超过 20MB，钉钉发不了`);
      const isImage = ["png", "jpg", "jpeg", "gif", "bmp"].includes(ext);
      const mediaId = await upload(isImage ? "image" : "file", name, new Blob([await readFile(path)]));
      const [msgKey, msgParam] = isImage ? ["sampleImageMsg", { photoURL: mediaId }] : ["sampleFile", { mediaId, fileName: name, fileType: ext || "file" }];
      if ("group" in to) await robot("/v1.0/robot/groupMessages/send", { openConversationId: to.group }, msgKey, msgParam);
      else await toUser(to.user, msgKey, msgParam);
    },
    async download(downloadCode, dest, maxBytes = 20 * 1024 * 1024) {
      const { downloadUrl } = (await call("/v1.0/robot/messageFiles/download", { downloadCode, robotCode: o.robotCode })) as { downloadUrl?: string };
      if (!downloadUrl) throw new Error("钉钉没给附件下载地址");
      const r = await fetchGuarded(downloadUrl);
      if (!r.ok || !r.body) throw new Error(`附件下载失败：HTTP ${r.status}`);
      const tooBig = () => new Error(`附件太大（超过 ${maxBytes >> 20}MB）`);
      if (Number(r.headers.get("content-length") ?? 0) > maxBytes) throw tooBig();
      let n = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _e, cb) {
          n += chunk.length;
          cb(n > maxBytes ? tooBig() : null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(r.body as any), limit, createWriteStream(dest, { flags: "wx" }));
      } catch (err) {
        await rm(dest, { force: true });
        throw err;
      }
    },
  };
}
