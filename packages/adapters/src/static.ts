/**
 * 控制台的静态文件（apps/web 构建出的 dist），网关在 / 下提供。只读这个目录里的普通文件，
 * 带 CSP（只许同源脚本、不许被别的页面嵌）；index.html 不缓存（新版本协议对得上），带 hash 的资源长缓存。
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import type { Route } from "@retinuum/home";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export function staticRoute(dir: string): Route {
  const root = existsSync(dir) ? realpathSync(dir) : dir;
  return (ctx) => {
    if (ctx.req.method !== "GET" && ctx.req.method !== "HEAD") return false;
    let path = decodeURIComponent(ctx.url.pathname);
    if (path === "/" || path === "/pair" || path.startsWith("/approve/")) path = "/index.html"; // 单页应用的几个入口
    if (path.includes("\0")) return false;
    const file = join(root, path);
    if (!existsSync(file)) return false;
    const real = realpathSync(file);
    if (!real.startsWith(root + sep) || !statSync(real).isFile()) return false;
    const type = TYPES[extname(real)];
    if (!type) return false;
    ctx.res.writeHead(200, {
      "content-type": type,
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": /\.[0-9a-f]{8,}\./.test(real) || real.startsWith(join(root, "assets") + sep) ? "public, max-age=31536000, immutable" : "no-cache",
    });
    ctx.res.end(ctx.req.method === "HEAD" ? undefined : readFileSync(real));
    return true;
  };
}
