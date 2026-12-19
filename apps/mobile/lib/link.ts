/**
 * 配对链接：`pnpm gateway pair --name iphone --url https://<主机>` 打印的 https://<主机>/pair#<码>（扫二维码或粘贴）。
 * 拆成网关地址和码；码在 # 后面，不会进任何服务器日志。
 */
export function parsePairLink(text: string): { base: string; code: string } | undefined {
  const s = text.trim();
  const m = /^(https?:\/\/[^/?#\s]+(?:\/[^?#\s]*?)?)\/pair\/?#([\w-]{8,200})$/.exec(s);
  if (!m) return undefined;
  return { base: m[1]!, code: m[2]! };
}

/** 网关的 HTTP 地址 → WebSocket 地址（同一个端口）。 */
export function wsUrl(base: string): string {
  return `${base.replace(/^http/, "ws").replace(/\/$/, "")}/`;
}

/** POST /pair {code} → 这台设备自己的 owner 令牌。 */
export async function redeem(base: string, code: string, f: typeof fetch = fetch): Promise<{ name: string; token: string }> {
  const res = await f(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const body = (await res.json().catch(() => ({}))) as { name?: string; token?: string; error?: string };
  if (!res.ok || !body.token || !body.name) throw new Error(body.error ?? `配对失败（${res.status}）`);
  return { name: body.name, token: body.token };
}
