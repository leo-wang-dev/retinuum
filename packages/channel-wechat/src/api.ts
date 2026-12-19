/**
 * 个人微信的接口：腾讯 iLink 机器人协议（ClawBot，和 YOS 的 wechat-connector 同一套）。
 * - 登录：扫码（get_bot_qrcode → get_qrcode_status），确认后拿到 bot_token，之后所有请求带它。
 * - 收消息：长轮询 getupdates（游标 get_updates_buf）。
 * - 发消息：sendmessage，带上这个人最近一条消息给的 context_token（没有也照发，平台决定放不放）。
 * - 附件：CDN 上的文件是 AES-128-ECB 加密的，下载后解密。
 * - 发文件：本地加密（每个文件一把新 key）→ getuploadurl → 传到 CDN 拿下载参数 → sendmessage 发图片/文件消息（YOS media-upload.mjs）。
 * 只做私聊：协议里没有群聊回复的办法（YOS 也只做了私聊）。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";

const DEFAULT_BASE = "https://ilinkai.weixin.qq.com";
const DEFAULT_CDN = "https://novac2c.cdn.weixin.qq.com/c2c";
const CHANNEL_VERSION = "2.4.6"; // YOS 实测可用的协议版本
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 6);
/** 发出去的文件最大多少（YOS 100MB；send_file 工具本身限 30MB）。 */
const MAX_UPLOAD = 100 * 1024 * 1024;
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);

/** 微信接口返回了错误码（请求到了、被拒了）。-2：拒发（会话过期或额度用完，要等对方再发一条）；-14：登录失效。 */
export class WechatError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/** 本地文件发不了（读不了、太大）：重试没用。消息里不带路径。 */
export class WechatFileError extends Error {}

/** CDN 上一个附件：下载参数或完整地址，加解密的 key（消息里给的两种写法之一）。 */
export interface WechatMedia {
  param?: string;
  url?: string;
  /** media.aes_key：base64（里面是 hex 或原始 16 字节）。 */
  aesKey?: string;
  /** 图片的 aeskey：直接是 hex。 */
  aesHex?: string;
}

export interface WechatApi {
  getUpdates(cursor: string, signal?: AbortSignal): Promise<{ msgs: any[]; cursor?: string }>;
  sendText(to: string, text: string, contextToken?: string): Promise<void>;
  /** 上传一个本地文件并发出去（图片按图片发，其余按文件发）。本地的问题抛 WechatFileError。 */
  sendFile(to: string, path: string, contextToken?: string): Promise<void>;
  typingTicket(to: string, contextToken?: string): Promise<string | undefined>;
  sendTyping(to: string, ticket: string, on: boolean): Promise<void>;
  /** 下载并解密一个附件，最多 maxBytes（默认 50MB）。 */
  download(media: WechatMedia, dest: string, maxBytes?: number): Promise<void>;
  notifyStart(): Promise<void>;
  notifyStop(): Promise<void>;
}

/** 扫码登录得到的：bot_token 是凭证（存盘 0600，不打日志）；userId 是扫码的人，就是主人。 */
export interface WechatSession {
  token: string;
  baseUrl: string;
  botId: string;
  userId: string;
  savedAt: string;
}

const uin = () => Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64");
const codeOf = (j: any): number | undefined => {
  const c = Number.isFinite(Number(j?.errcode)) ? Number(j.errcode) : Number(j?.ret);
  return Number.isFinite(c) ? c : undefined;
};

export function createWechatApi(o: { token: string; baseUrl?: string; cdnBaseUrl?: string; fetch?: typeof fetch; timeoutMs?: number; stallMs?: number; maxUploadBytes?: number }): WechatApi {
  const f = o.fetch ?? fetch;
  const base = (o.baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const cdn = (o.cdnBaseUrl || DEFAULT_CDN).replace(/\/+$/, "");

  async function post(path: string, body: object, timeoutMs = o.timeoutMs ?? 15_000, signal?: AbortSignal): Promise<any> {
    const r = await f(base + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        AuthorizationType: "ilink_bot_token",
        "X-WECHAT-UIN": uin(),
        "iLink-App-Id": "bot",
        "iLink-App-ClientVersion": CLIENT_VERSION,
        Authorization: `Bearer ${o.token}`,
      },
      body: JSON.stringify({ ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: "retinuum" } }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    // 读不出结果：不知道发没发出去，按网络错误处理（不是 WechatError；连接器记下等下一条消息，不原地重发）
    const j = r.ok ? await r.text().then(parseBigJson).catch(() => undefined) : undefined;
    if (!j || typeof j !== "object") throw new Error(`微信 ${path}：HTTP ${r.status}，结果读不出来`);
    const code = codeOf(j);
    // 成功 = 错误码没有或为 0。拒绝常常只带 errcode 不带 ret（YOS bf93bf4：当成成功，回复静默丢了）
    if (code !== undefined && code !== 0) throw new WechatError(`微信 ${path} 出错：${code} ${j.errmsg ?? ""}`.trim(), code);
    return j;
  }

  async function get(url: string, signal: AbortSignal): Promise<Response> {
    // 地址可能来自服务端（full_url）：只认 https + qq.com 的域名，跳转也一样（YOS inbound-files 护栏）
    for (let hop = 0; hop < 4; hop++) {
      const u = new URL(url);
      if (u.protocol !== "https:" || !(u.hostname === "qq.com" || u.hostname.endsWith(".qq.com")) || u.username || u.password) throw new Error(`附件地址不受信：${u.hostname}`);
      const r = await f(u.toString(), { redirect: "manual", signal });
      const to = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
      if (!to) return r;
      url = new URL(to, u).toString();
    }
    throw new Error("附件地址跳转太多次");
  }

  /** 服务端给的上传地址：只认 CDN 那台机器的 /upload，https（YOS trustedCdnUploadUrl）。 */
  function uploadUrl(r: any, filekey: string): string {
    const c = new URL(cdn);
    let u: URL;
    if (r.upload_full_url) u = new URL(String(r.upload_full_url));
    else if (r.upload_param) {
      u = new URL(`${cdn}/upload`);
      u.searchParams.set("encrypted_query_param", String(r.upload_param));
      u.searchParams.set("filekey", filekey);
    } else throw new Error("微信上传：没给上传地址");
    if (u.protocol !== "https:" || u.hostname !== c.hostname || (u.port && u.port !== "443") || u.pathname !== `${c.pathname.replace(/\/+$/, "")}/upload` || u.username || u.password) throw new Error(`上传地址不受信：${u.hostname}`);
    return u.toString();
  }

  async function sendItem(to: string, item: object, contextToken?: string) {
    await post("/ilink/bot/sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: `retinuum:${randomUUID()}`,
        message_type: 2,
        message_state: 2,
        ...(contextToken ? { context_token: contextToken } : {}),
        item_list: [item],
      },
    });
  }

  return {
    async getUpdates(cursor, signal) {
      const j = await post("/ilink/bot/getupdates", { get_updates_buf: cursor }, 40_000, signal);
      return { msgs: Array.isArray(j.msgs) ? j.msgs : [], cursor: j.get_updates_buf || undefined };
    },
    async sendText(to, text, contextToken) {
      await sendItem(to, { type: 1, text_item: { text } }, contextToken);
    },
    async sendFile(to, path, contextToken) {
      const name = basename(path);
      const max = o.maxUploadBytes ?? MAX_UPLOAD;
      const size = await stat(path).then((s) => (s.isFile() ? s.size : -1), () => -1);
      if (size < 0) throw new WechatFileError("读不了这个文件");
      if (size > max) throw new WechatFileError(`文件太大（超过 ${Math.floor(max / 1024 / 1024)}MB）`);
      const plain = await readFile(path).catch(() => {
        throw new WechatFileError("读不了这个文件");
      });
      const image = IMAGE_EXT.has(extname(name).slice(1).toLowerCase());
      const key = randomBytes(16);
      const filekey = randomBytes(16).toString("hex");
      const c = createCipheriv("aes-128-ecb", key, null);
      const data = Buffer.concat([c.update(plain), c.final()]);
      const r = await post("/ilink/bot/getuploadurl", {
        filekey,
        media_type: image ? 1 : 3,
        to_user_id: to,
        rawsize: plain.length,
        rawfilemd5: createHash("md5").update(plain).digest("hex"),
        filesize: data.length,
        no_need_thumb: true,
        aeskey: key.toString("hex"),
      });
      const url = uploadUrl(r, filekey);
      // 传 CDN 还没发消息，重传不会让对方收到两份：5xx、网络错误最多传 3 次；4xx 不重传。地址里有加密参数，不打出来
      let param: string | null = null;
      for (let i = 1; ; i++) {
        let status = 0;
        try {
          const res = await f(url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: data, signal: AbortSignal.timeout(120_000) });
          status = res.status;
          if (!res.ok) throw new Error(`微信 CDN 上传：HTTP ${res.status}`);
          param = res.headers.get("x-encrypted-param");
          if (!param) throw new Error("微信 CDN 上传：没给下载参数");
          break;
        } catch (err) {
          if (i >= 3 || (status > 0 && status < 500)) throw err;
        }
      }
      const media = { encrypt_query_param: param, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 };
      await sendItem(to, image ? { type: 2, image_item: { media, mid_size: data.length } } : { type: 4, file_item: { media, file_name: name, len: String(plain.length) } }, contextToken);
    },
    async typingTicket(to, contextToken) {
      const j = await post("/ilink/bot/getconfig", { ilink_user_id: to, ...(contextToken ? { context_token: contextToken } : {}) }, 10_000);
      return j.typing_ticket || undefined;
    },
    async sendTyping(to, ticket, on) {
      await post("/ilink/bot/sendtyping", { ilink_user_id: to, typing_ticket: ticket, status: on ? 1 : 2 }, 10_000);
    },
    async download(media, dest, maxBytes = 50 * 1024 * 1024) {
      const url = media.url || `${cdn}/download?${new URLSearchParams({ encrypted_query_param: media.param ?? "" })}`;
      // 慢的不杀，停住的才杀（YOS f4b0059：总时长 15 秒把慢链路上 1.6MB 的 Excel 杀了）；总共最多 15 分钟
      const ctl = new AbortController();
      const total = setTimeout(() => ctl.abort(new Error("附件下载超过 15 分钟")), 15 * 60_000);
      let stall: NodeJS.Timeout | undefined;
      const alive = () => {
        clearTimeout(stall);
        stall = setTimeout(() => ctl.abort(new Error("附件下载停住了")), o.stallMs ?? 45_000);
      };
      try {
        alive();
        const r = await get(url, ctl.signal);
        if (!r.ok || !r.body) throw new Error(`附件下载失败：HTTP ${r.status}`);
        if (Number(r.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`附件太大（超过 ${maxBytes >> 20}MB）`);
        const parts: Buffer[] = [];
        let n = 0;
        const reader = r.body.getReader();
        ctl.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
        for (;;) {
          const { done, value } = await reader.read();
          if (ctl.signal.aborted) throw ctl.signal.reason;
          if (done) break;
          alive();
          n += value.length;
          if (n > maxBytes) throw new Error(`附件太大（超过 ${maxBytes >> 20}MB）`);
          parts.push(Buffer.from(value));
        }
        const data = Buffer.concat(parts);
        // 没给 key 的是明文（只有图片会这样，文件/视频/语音没 key 不收）：照原样存（YOS inbound-media、iLink 插件同样处理）
        const key = aesKeyOf(media);
        await writeFile(dest, key ? decrypt(data, key) : data, { flag: "wx" });
      } finally {
        clearTimeout(total);
        clearTimeout(stall);
      }
    },
    async notifyStart() {
      await post("/ilink/bot/msg/notifystart", {}, 10_000);
    },
    async notifyStop() {
      await post("/ilink/bot/msg/notifystop", {}, 10_000);
    },
  };
}

/** 超出安全整数的数字按原文取成字符串（message_id 等编号超过 2^53 时，不同消息不会变成同一个编号、被去重吃掉）。 */
function parseBigJson(text: string): any {
  return (JSON.parse as (t: string, r: (k: string, v: unknown, c?: { source?: string }) => unknown) => unknown)(text, (_k, v, c) =>
    typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v) && c?.source ? c.source : v,
  );
}

function aesKeyOf(m: WechatMedia): Buffer | undefined {
  if (m.aesHex) return Buffer.from(m.aesHex, "hex");
  if (!m.aesKey) return undefined;
  const d = Buffer.from(m.aesKey, "base64");
  return d.length === 32 ? Buffer.from(d.toString("ascii"), "hex") : d;
}

function decrypt(data: Buffer, key: Buffer): Buffer {
  const d = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([d.update(data), d.final()]);
}

/** 扫码登录：onQr 拿到要扫的内容（一个链接，或 data:image 的图），扫码确认后返回会话。二维码过期最多换 3 次。 */
export async function qrLogin(o: { baseUrl?: string; fetch?: typeof fetch; onQr: (content: string) => void; onStatus?: (s: string) => void; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> }): Promise<WechatSession> {
  const f = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let base = (o.baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "iLink-App-Id": "bot", "iLink-App-ClientVersion": CLIENT_VERSION };
  const json = async (r: Response) => {
    if (!r.ok) throw new Error(`微信登录接口：HTTP ${r.status}`);
    return (await r.json()) as any;
  };
  for (let refresh = 0; refresh <= 3; refresh++) {
    const qr = await json(await f(`${base}/ilink/bot/get_bot_qrcode?bot_type=3`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ local_token_list: [] }), signal: o.signal }));
    if (!qr.qrcode || !qr.qrcode_img_content) throw new Error("没拿到二维码");
    o.onQr(qr.qrcode_img_content);
    for (;;) {
      if (o.signal?.aborted) throw new Error("登录取消了");
      let s: any;
      try {
        s = await json(await f(`${base}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`, { headers, signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(35_000)]) : AbortSignal.timeout(35_000) }));
      } catch (err) {
        if ((err as Error).name !== "TimeoutError") throw err;
        s = { status: "wait" }; // 长轮询超时：接着等
      }
      if (s.status === "scaned") o.onStatus?.("已扫码，请在手机上确认");
      if (s.status === "need_verifycode") o.onStatus?.("手机上显示了配对码，按提示操作");
      if (s.status === "scaned_but_redirect" && s.redirect_host) base = `https://${s.redirect_host}`;
      if (s.status === "verify_code_blocked") throw new Error("配对码错太多次，重新登录");
      if (s.status === "binded_redirect") throw new Error("这个微信已经绑在别的机器人上了");
      if (s.status === "confirmed") {
        if (!s.bot_token || !s.ilink_user_id) throw new Error("登录确认了，但没拿到凭证");
        return { token: s.bot_token, baseUrl: s.baseurl || base, botId: s.ilink_bot_id ?? "", userId: s.ilink_user_id, savedAt: new Date().toISOString() };
      }
      if (s.status === "expired") break;
      await sleep(1000);
    }
  }
  throw new Error("二维码过期 3 次了，重新登录");
}
