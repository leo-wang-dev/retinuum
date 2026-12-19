/**
 * 星云传输（企业微信 iPad 协议云设备，https://api.xingyapi.com）。
 * 收：控制台把事件签名转发到本机回调（X-Nebula-Signature = hex(HMAC-SHA256(回调密钥, 时间戳 + "." + 原始请求体))），
 * 验签不过回 401；时间戳和本机差 5 分钟以上也 401（截下来的请求过后重放不进来；时间窗内的重放按消息 id 去重，
 * 重启后 Home 收件箱也按消息 id 去重）。启动时按落盘的 syncKey 补收一次停机期间落空的推送（不轮询）。
 * 发：接口全是 POST JSON，头 X-Nebula-Key，体带 instance_guid；信封 { ok, code, message, data }。
 *
 * 实测的坑（YOS lib/worktool/xingyun.mjs 和各修复提交）：
 * - 群 id、userId 是 17 位左右的整数，超出 JS 安全整数：收的时候按原文取成字符串，发的时候按原文写回（YOS 用 Number() 会丢精度）。
 * - @ 有两种编码：type 5（text 里不带 @）和 type 10（base64 protobuf：1 = userId，2 = 昵称）。
 *   手打「@本号」没从成员列表里选时消息里没有 @ 段，按本号昵称认（YOS f1f11bf）；@所有人不算。
 * - 引用本号的消息算 @，被引用的内容一起给（YOS 87fe7bb；文档没写，extraData 字段 1002 的 protobuf）。
 * - 同一条语音会换个 id 再推一次（appInfo 相同）：按 appInfo 只收一次；语音走转文字。
 * - 本号经接口发出的消息会同步回来：发言人是本号的一律不处理（真人在本号手机上打的字也看不到，见文档）。
 * - 停机期间积压的 @（超过 10 分钟）只当普通群消息，不在事后突然回话（YOS 9858377）。
 * - 会话 id 直接用 roomId（不按群名，改名、同名都不怕；YOS 按群名踩过改名、无名群、同名群一串坑）。
 * - 本号信息查询临时失败不丢消息：这条过一会儿再试，最多 3 次（YOS 4be4207）；昵称查不到就用 userId。
 * - 各群并行处理、同群按顺序：一个群的语音转写（几十秒）、接口重试不堵别的群（堵久了别的群的 @ 会被当成积压的旧 @）。
 * - 发文件：先上传（/api/cdn/uploadImage、uploadFile，base64 放在 JSON 里）再发（sendImage、sendFile 带上传返回的内容，文件再带 name）。
 *   jpg/png/gif 按图片发，别的（含 webp）按文件。上传请求体最大 50MB（base64 后原文件约 35MB），send_file 只收 30MB 以内的，不用再查。
 *   上传、发送都不重试：超时的时候可能已经发出去了。
 * - syncKey 处理完才落盘，而且不越过还没处理完的事件（各群并行，后到的可能先处理完）：中途崩了，重启补收不漏。
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { GroupMessage, GroupSender } from "./connector.ts";

export const XINGYUN_API = "https://api.xingyapi.com";
const OFFLINE = ["-11002", "-11004", "-1008"]; // 掉线 / 顶号 / 手机退出：要人工重新扫码
const MAX_SKEW_MS = 5 * 60_000;
const MEDIA: Record<number, "image" | "file" | "voice" | "video"> = { 14: "image", 101: "image", 15: "file", 102: "file", 16: "voice", 23: "video" };

/** 超出安全整数的数字按原文取成字符串（只看 JSON 数字本身，正文里的长数字不受影响）。 */
export function parseBigJson(text: string): any {
  return (JSON.parse as (t: string, r: (k: string, v: unknown, c?: { source?: string }) => unknown) => unknown)(text, (_k, v, c) =>
    typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v) && c?.source ? c.source : v,
  );
}

/** bigint 按原文数字写进 JSON。 */
export function stringifyBig(body: unknown): string {
  return JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? `\u0000big:${v}` : v)).replace(/"\\u0000big:(-?\d+)"/g, "$1");
}

export function verifySignature(o: { secret: string; timestamp?: string; signature?: string; rawBody: Buffer }): boolean {
  if (!o.secret || !o.timestamp || !o.signature) return false;
  const expected = createHmac("sha256", o.secret).update(`${o.timestamp}.`).update(o.rawBody).digest();
  const given = Buffer.from(o.signature.trim(), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---- protobuf（只读 @ 和引用要的几个字段） ----
function readFields(bytes: Buffer): [number, bigint | Buffer][] {
  const out: [number, bigint | Buffer][] = [];
  let i = 0;
  const varint = () => {
    let v = 0n;
    let shift = 0n;
    while (i < bytes.length) {
      const b = bytes[i++]!;
      v |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if (!(b & 0x80)) return v;
    }
    throw new Error("truncated varint");
  };
  while (i < bytes.length) {
    const key = varint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) out.push([field, varint()]);
    else if (wire === 2) {
      const len = Number(varint());
      if (i + len > bytes.length) throw new Error("truncated field");
      out.push([field, bytes.subarray(i, i + len)]);
      i += len;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`wire type ${wire}`);
  }
  return out;
}
const bufOf = (fields: [number, bigint | Buffer][], n: number) => fields.find(([f, v]) => f === n && Buffer.isBuffer(v))?.[1] as Buffer | undefined;
const numOf = (fields: [number, bigint | Buffer][], n: number) => fields.find(([f, v]) => f === n && typeof v === "bigint")?.[1] as bigint | undefined;

/** 文本事件 content（段数组）→ 正文 + 被 @ 的人。type 0 文本 / 3 表情 / 5 @ / 10 @ 编码版（正文里跳过）。 */
export function parseEventText(content: unknown): { text: string; mentions: { userId: string; name: string }[] } {
  const mentions: { userId: string; name: string }[] = [];
  let text = "";
  for (const seg of Array.isArray(content) ? content : []) {
    if (seg?.type === 10) {
      try {
        const f = readFields(Buffer.from(String(seg.text ?? ""), "base64"));
        const id = numOf(f, 1);
        if (id !== undefined) mentions.push({ userId: String(id), name: bufOf(f, 2)?.toString("utf8") ?? "" });
      } catch {}
      continue;
    }
    if (seg?.type === 5) {
      mentions.push({ userId: seg.userId == null || seg.userId === "" ? "all" : String(seg.userId), name: String(seg.text ?? "") });
      text += `@${seg.text ?? ""}`;
      continue;
    }
    text += String(seg?.text ?? "");
  }
  return { text, mentions };
}

/** 引用回复：extraData（base64 protobuf）字段 1002 = { 1: 被引用消息 { 1 发送人, 6 昵称, 101[] 正文段 }, 10: 客户端渲染的「昵称：摘要」 }。 */
export function parseQuote(extraData: unknown): { userId: string; name: string; text: string } | undefined {
  try {
    const q = bufOf(readFields(Buffer.from(String(extraData ?? ""), "base64")), 1002);
    if (!q) return;
    const fields = readFields(q);
    const msg = readFields(bufOf(fields, 1) ?? Buffer.alloc(0));
    const userId = String(numOf(msg, 1) ?? "");
    const name = (bufOf(msg, 6) ?? bufOf(msg, 11))?.toString("utf8") ?? "";
    let text = "";
    for (const [f, seg] of msg) {
      if (f !== 101 || !Buffer.isBuffer(seg)) continue;
      const body = bufOf(readFields(bufOf(readFields(seg), 1) ?? Buffer.alloc(0)), 2);
      const part = body && bufOf(readFields(body), 1);
      if (part) text += part.toString("utf8");
    }
    if (!text) {
      // 引用的是图片、文件：用渲染串里的摘要
      const rendered = bufOf(fields, 10)?.toString("utf8") ?? "";
      const head = `「${name}：`;
      const end = rendered.lastIndexOf("」\n- ");
      if (rendered.startsWith(head) && end > head.length) text = rendered.slice(head.length, end);
    }
    return userId || text ? { userId, name, text: text.trim() } : undefined;
  } catch {
    return;
  }
}

export interface XingyunOptions {
  apiKey: string;
  instance: string;
  /** 控制台「实例与回调」的回调密钥（whsec_…）。没有就一律 401。 */
  callbackSecret: string;
  base?: string;
  /** 本号昵称的另一种写法（手打 @ 时认）。 */
  robotName?: string;
  data: string;
  /** 解析好的群消息交给谁（GroupConnector.accept）。 */
  onMessage(m: GroupMessage): void;
  fetch?: typeof fetch;
  log?: (s: string) => void;
  retryMs?: number;
  staleMs?: number;
}

export function createXingyun(o: XingyunOptions) {
  const f = o.fetch ?? fetch;
  const log = o.log ?? (() => {});
  const base = (o.base ?? XINGYUN_API).replace(/\/+$/, "");
  const retryMs = o.retryMs ?? 5000;
  const staleMs = o.staleMs ?? 600_000;
  const stateFile = join(o.data, "worktool", "xingyun.json");
  const state: { syncKey?: number } = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const names = new Map<string, string>();
  const seen = new Set<string>();
  let self: { id: string; name: string } | undefined;
  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const queues = new Map<string, Promise<void>>();
  // syncKey：还没处理完的（可能重复）、已处理完但前面还有没完的
  const inflight: number[] = [];
  const doneKeys: number[] = [];

  async function call(path: string, body: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<any> {
    const r = await f(`${base}${path}`, {
      method: "POST",
      headers: { "X-Nebula-Key": o.apiKey, "content-type": "application/json" },
      body: stringifyBig({ instance_guid: o.instance, ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let env: any;
    try {
      env = parseBigJson(text);
    } catch {
      throw new Error(`星云 ${path}：HTTP ${r.status} ${text.slice(0, 200)}`);
    }
    if (env?.ok !== true || env.code !== 0) throw new Error(`星云 ${path} 失败：${env?.code} ${String(env?.message ?? "").slice(0, 200)}`);
    return env.data;
  }

  const save = () => {
    mkdirSync(join(o.data, "worktool"), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state));
  };
  const saveSyncKey = (v: unknown) => {
    const n = Number(v);
    if (!n || (state.syncKey !== undefined && n <= state.syncKey)) return; // 只进不退
    state.syncKey = n;
    save();
  };

  async function ensureSelf() {
    if (self) return self;
    const info = await call("/api/personal/getInfo");
    const id = String(info?.uin ?? "");
    if (!id || id === "0") throw new Error("星云账号没登录");
    return (self = { id, name: String(info?.name ?? "").trim() });
  }

  async function userName(id: string): Promise<string | undefined> {
    if (names.has(id)) return names.get(id);
    const rows = await call("/api/contact/getUserProfileDetail", { userIdList: [BigInt(id)] });
    const row = (Array.isArray(rows) ? rows : []).find((x: any) => String(x?.vid ?? x?.info?.uin) === id);
    const name = String(row?.info?.name || row?.info?.realName || "").trim();
    if (name) names.set(id, name);
    return name || undefined;
  }

  const bytesOf = (d: any) => {
    const b64 = typeof d === "string" ? d : d?.base64 || d?.fileBase64 || d?.data || "";
    if (!b64) throw new Error("星云没给出文件内容");
    return Buffer.from(String(b64), "base64");
  };
  async function download(ev: any): Promise<Buffer> {
    const t = Number(ev.contentType);
    const c = ev.content ?? {};
    if (t === 14 || t === 15) return bytesOf(await call("/api/cdn/download", { fileId: c.id, fileType: t === 14 ? 1 : 5, aesKey: c.aesKey }, 300_000));
    return bytesOf(await call("/api/cdn/urlDownload", { url: c.url, aesKey: c.aesKey, wechatAuthKey: c.wechatAuthKey }, 300_000));
  }

  async function voiceText(msgId: unknown): Promise<string> {
    const task = await call("/api/message/voiceToTextGetId", { msgId });
    if (!task?.voiceId) return "";
    let wait = Number(task.queryIntervalMs) || 0;
    for (let i = 0; i < 15; i++) {
      if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 3000)));
      const r = await call("/api/message/voiceToTextQuery", { voiceId: task.voiceId, msgId, seqId: 0, scene: 2 });
      if (r?.isEnd) return String(r.text ?? "").trim();
      wait = Number(r?.queryIntervalMs) || 800;
    }
    return "";
  }

  /** 一条星云事件 → 群消息。查询失败抛错（这条稍后重试）。 */
  async function handle(ev: any) {
    if (Number(ev?.messageType) !== 1) return; // 只接群；私聊、系统通知不接
    const id = String(ev?.id ?? "");
    const roomId = String(ev?.roomId ?? "");
    const contentType = Number(ev?.contentType);
    const kind = MEDIA[contentType];
    const isText = contentType === 0 || contentType === 2;
    if (!id || !/^\d+$/.test(roomId) || roomId === "0" || (!isText && !kind)) return;
    const me = await ensureSelf();
    const from = String(ev?.fromUserId ?? "");
    if (from === me.id) return;
    // 同一条语音换 id 再推一次：按 appInfo 认
    const messageId = kind === "voice" && ev.appInfo ? `v${createHash("sha1").update(String(ev.appInfo)).digest("hex").slice(0, 20)}` : `x${id}`;
    if (seen.has(messageId)) return;
    const senderName = (await userName(from).catch((err) => (log(`查昵称失败：${err instanceof Error ? err.message : err}`), undefined))) ?? from;
    let text = "";
    let mentioned = false;
    let quote: string | undefined;
    let files: GroupMessage["files"];
    if (isText) {
      const p = parseEventText(ev.content);
      const mine = p.mentions.filter((m) => m.userId === me.id);
      const typed = [...new Set([me.name, o.robotName].filter((n): n is string => !!n))].filter((n) => p.text.includes(`@${n}`));
      const q = parseQuote(ev.extraData);
      mentioned = mine.length > 0 || typed.length > 0 || (!!q && q.userId === me.id);
      text = p.text;
      for (const n of [...mine.map((m) => m.name), ...typed]) if (n) text = text.split(`@${n}`).join("");
      text = text.trim();
      if (q?.text) quote = `${q.name || "某人"}：${q.text}`;
    } else if (kind === "image" || kind === "file") {
      const name = kind === "image" ? "image.jpg" : String(ev.content?.name ?? ev.content?.fileName ?? "file");
      files = [{ name, kind: kind === "image" ? "图片" : "文件", save: async (dest: string) => writeFile(dest, await download(ev)) }];
    } else if (kind === "voice") {
      const said = await voiceText(ev.id).catch((err) => (log(`语音转文字失败：${err instanceof Error ? err.message : err}`), ""));
      text = said ? `[语音] ${said}` : `[语音 ${Number(ev.content?.voiceTime) || "?"} 秒，没转出文字]`;
    } else text = "[视频]";
    if (!text && !files && !mentioned) return;
    seen.add(messageId);
    if (seen.size > 2000) seen.delete(seen.values().next().value!);
    const stale = Date.now() - Number(ev?.sendTime || 0) * 1000 > staleMs;
    o.onMessage({ conversation: roomId, messageId, sender: from, senderName, text, mentioned: mentioned && !stale, quote, files, at: from });
  }

  /** 一个 syncKey 开始处理；返回处理完时调的。存盘只存到「比所有还没处理完的都小」的最大已处理 key。 */
  function track(v: unknown): () => void {
    const key = Number(v);
    if (!key) return () => {};
    inflight.push(key);
    return () => {
      inflight.splice(inflight.indexOf(key), 1);
      doneKeys.push(key);
      const floor = inflight.length ? Math.min(...inflight) : Infinity;
      const safe = doneKeys.filter((k) => k < floor);
      if (!safe.length) return;
      saveSyncKey(Math.max(...safe));
      doneKeys.splice(0, doneKeys.length, ...doneKeys.filter((k) => k >= floor));
    };
  }

  /** 排进它那个群的队列（同群「先发图、紧接着 @」要按顺序，不同群并行）；失败的那条过 retryMs 再试，最多 3 次。处理完（或放弃）时兑现。 */
  function enqueue(ev: any, key: unknown = ev?.syncKey): Promise<void> {
    const room = String(ev?.roomId ?? "");
    const done = track(key);
    return new Promise<void>((resolve) => {
      const run = (attempt: number) => {
        const next = (queues.get(room) ?? Promise.resolve()).then(async () => {
          if (stopped) return resolve(); // 停了：不记成处理过
          try {
            await handle(ev);
          } catch (err) {
            log(`星云事件 ${String(ev?.id ?? "")} 处理失败（${attempt}/3）：${err instanceof Error ? err.message : err}`);
            if (attempt < 3) {
              const t = setTimeout(() => (timers.delete(t), run(attempt + 1)), retryMs);
              timers.add(t);
              return;
            }
          }
          done();
          resolve();
        });
        queues.set(room, next);
        void next.then(() => {
          if (queues.get(room) === next) queues.delete(room);
        });
      };
      run(1);
    });
  }

  /** 回调头：签名头都在、时间戳在 ±5 分钟内（不读请求体，先挡掉）。返回 200 或 401。 */
  function checkHeaders(headers: Record<string, string | string[] | undefined>): number {
    const h = (k: string) => {
      const v = headers[k];
      return Array.isArray(v) ? v[0] : v;
    };
    const ts = Number(h("x-nebula-timestamp"));
    if (!h("x-nebula-signature") || !Number.isFinite(ts) || ts <= 0) return 401;
    const ms = ts > 1e12 ? ts : ts * 1000; // 秒或毫秒
    return Math.abs(Date.now() - ms) > MAX_SKEW_MS ? 401 : 200;
  }

  /** 回调请求：返回 HTTP 状态码（200 先应答，处理在后台排队）。 */
  function onCallback(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): number {
    const h = (k: string) => {
      const v = headers[k];
      return Array.isArray(v) ? v[0] : v;
    };
    if (checkHeaders(headers) !== 200 || !verifySignature({ secret: o.callbackSecret, timestamp: h("x-nebula-timestamp"), signature: h("x-nebula-signature"), rawBody })) {
      log("星云回调验签不过（或时间戳差太多），拒收");
      return 401;
    }
    let events: unknown;
    try {
      events = parseBigJson(rawBody.toString("utf8"))?.events;
    } catch {
      return 400;
    }
    for (const ev of Array.isArray(events) ? events : []) {
      // 连接事件：{ code, message }，顶号、过期、手机退出要重新扫码
      if (ev?.contentType == null && ev?.code != null) {
        const s = `${ev.code} ${String(ev.message ?? "")}`;
        log(OFFLINE.some((c) => s.includes(c)) ? `星云账号掉线，要重新扫码：${s}` : `星云连接事件：${s}`);
        continue;
      }
      void enqueue(ev);
    }
    return 200;
  }

  /** 启动：确认登录，按落盘游标补收停机期间的消息（第一次启动没有游标，不补）。一页处理完才存这页的 syncKey。 */
  async function start() {
    const me = await ensureSelf();
    let key = state.syncKey;
    for (let page = 0; key !== undefined && page < 100; page++) {
      const d = await call("/api/message/sync", { limit: 50, syncKey: key });
      const next = Number(d?.syncKey);
      const done = track(next > key ? next : undefined);
      await Promise.all((d?.list ?? []).map((ev: any) => enqueue(ev, undefined)));
      if (stopped) break;
      done();
      if (d?.isEnd !== false || !(next > key)) break;
      key = next;
    }
    return me;
  }

  const sender: GroupSender = {
    async send(conversation, text, at) {
      if (!/^\d+$/.test(conversation)) throw new Error(`不是星云群 id：${conversation}`);
      // conversationId 按字符串发（YOS 现网就是这样）；userId 是数字，按原文写
      if (at && /^\d+$/.test(at)) await call("/api/message/sendRichText", { conversationId: conversation, content: [{ type: 5, userId: BigInt(at) }, { type: 0, text: ` ${text}` }] });
      else await call("/api/message/sendText", { conversationId: conversation, content: text });
    },
    async sendFile(conversation, path) {
      if (!/^\d+$/.test(conversation)) throw new Error(`不是星云群 id：${conversation}`);
      const fileName = basename(path);
      const base64 = (await readFile(path)).toString("base64");
      if (/\.(jpe?g|png|gif)$/i.test(fileName)) {
        const content = await call("/api/cdn/uploadImage", { fileName, base64 }, 300_000);
        await call("/api/message/sendImage", { conversationId: conversation, content });
      } else {
        const uploaded = await call("/api/cdn/uploadFile", { fileName, base64 }, 300_000);
        await call("/api/message/sendFile", { conversationId: conversation, content: { ...uploaded, name: fileName } });
      }
    },
  };

  return {
    onCallback,
    checkHeaders,
    start,
    sender,
    /** 处理完排着的事件（测试用）。 */
    async idle() {
      while (queues.size) await Promise.all(queues.values());
    },
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
    },
  };
}
