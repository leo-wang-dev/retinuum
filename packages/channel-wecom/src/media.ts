/**
 * 收到的图片、文件、视频：消息里给的是加密文件的下载地址（5 分钟内有效）和每个地址自己的 aeskey。
 * 解密：AES-256-CBC，key = base64 解出的 32 字节，iv = key 前 16 字节，PKCS#7 填充到 32 字节
 * （Node 默认按 16 字节去填充会报错，所以自己去；和官方 SDK、YOS wecom-media.mjs 一样）。
 * 地址来自消息内容，当不可信输入：只认 https + 企微的域名。YOS 1ecaa86：真实落点是腾讯云 COS
 * （*.myqcloud.com），只放 qq.com 会把收到的图片、文件全拦下。
 */
import { createDecipheriv } from "node:crypto";

export const MEDIA_HOSTS = ["qq.com", "myqcloud.com"];

export function decryptMedia(data: Buffer, aesKey?: string): Buffer {
  if (!data.length) throw new Error("附件是空的");
  if (!aesKey) return data;
  const key = Buffer.from(aesKey, "base64");
  if (key.length !== 32) throw new Error("附件密钥不对");
  const d = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
  d.setAutoPadding(false);
  const out = Buffer.concat([d.update(data), d.final()]);
  const pad = out.at(-1) ?? 0;
  if (pad < 1 || pad > 32 || pad > out.length || !out.subarray(out.length - pad).every((b) => b === pad)) throw new Error("附件解密失败");
  return out.subarray(0, out.length - pad);
}

const hostOk = (u: URL) => u.protocol === "https:" && MEDIA_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));

/** 下载（最多 maxBytes，跟到企微域名内的跳转）并解密。返回内容和响应头里的文件名。 */
export async function downloadMedia(url: string, aesKey: string | undefined, o: { fetch?: typeof fetch; maxBytes?: number; timeoutMs?: number } = {}): Promise<{ data: Buffer; filename?: string }> {
  const f = o.fetch ?? fetch;
  const max = o.maxBytes ?? 30 * 1024 * 1024;
  const tooBig = () => new Error(`附件太大（超过 ${max >> 20}MB）`);
  let u = new URL(url);
  let r: Response | undefined;
  for (let hop = 0; hop < 4; hop++) {
    if (!hostOk(u)) throw new Error(`附件地址不是企微的：${u.hostname}`);
    r = await f(u, { redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!loc) break;
    u = new URL(loc, u);
    r = undefined;
  }
  if (!r) throw new Error("附件地址跳转太多");
  if (!r.ok || !r.body) throw new Error(`附件下载失败：HTTP ${r.status}`);
  if (Number(r.headers.get("content-length") ?? 0) > max) throw tooBig();
  const parts: Buffer[] = [];
  let n = 0;
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    n += chunk.length;
    if (n > max) throw tooBig();
    parts.push(Buffer.from(chunk));
  }
  return { data: decryptMedia(Buffer.concat(parts), aesKey), filename: filenameOf(r.headers.get("content-disposition") ?? "") };
}

function filenameOf(cd: string): string | undefined {
  const m = /filename\*=UTF-8''([^;\s]+)/i.exec(cd) ?? /filename="?([^";]+)"?/i.exec(cd);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]!).replace(/[/\\]/g, "_").trim() || undefined;
  } catch {
    return undefined;
  }
}
