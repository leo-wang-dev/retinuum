/**
 * 本机回调服务（默认只听 127.0.0.1，公网经反向代理进来）。
 * - WorkTool：POST /worktool/callback/<密钥>。WorkTool 云不会签名，只能把密钥放在路径里；定长比较，不泄露前缀。
 * - 星云：POST /xingyun/callback，验签见 xingyun.ts。
 * 都是先应答再处理（平台几秒内收不到应答会重发），请求体最多 20MB（图片回调带 base64）。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, RequestListener } from "node:http";

const MAX_BODY = 20e6;
const digest = (s: string) => createHash("sha256").update(s).digest();

export interface CallbackRoutes {
  /** WorkTool：路径里的密钥 + 收到的 JSON。 */
  worktool?: { secret: string; onBody(body: unknown): void };
  /** 星云：返回状态码（验签不过 401）。 */
  xingyun?: { onRequest(headers: IncomingMessage["headers"], raw: Buffer): number };
}

export function callbackListener(r: CallbackRoutes): RequestListener {
  if (r.worktool && !r.worktool.secret) throw new Error("WorkTool 回调要设密钥");
  const wtPath = r.worktool ? `/worktool/callback/${encodeURIComponent(r.worktool.secret)}` : "";
  return (req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    const route = req.method !== "POST" ? undefined : r.xingyun && path === "/xingyun/callback" ? "xingyun" : r.worktool && timingSafeEqual(digest(path), digest(wtPath)) ? "worktool" : undefined;
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on("end", () => {
      if (res.headersSent) return;
      const raw = Buffer.concat(parts);
      if (route === "xingyun") {
        const status = r.xingyun!.onRequest(req.headers, raw);
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ code: status === 200 ? 0 : status }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"code":0}');
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        return;
      }
      r.worktool!.onBody(body);
    });
  };
}
