/**
 * Webhook：外部系统（GitHub、表单、监控、家里的设备）推事件进来，唤醒一个分身。
 *   POST /hooks/<名字>    配置在 data/hooks.json（`pnpm gateway hooks add …` 生成密钥）
 * 事件投进那个分身的主人私聊，来源 event、算外部内容（和定时任务一样：做完由渠道推给主人；
 * 这一轮往外发东西要主人批）。不做模板：JSON 原文给模型，怎么读是模型的事。
 * 返回 202 只表示「收下了、落了盘」，不等这一轮做完。
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "@retinuum/core";
import type { Route } from "@retinuum/home";

export type HookSignature = "bearer" | "github" | "standard";
export interface Hook {
  name: string;
  persona: string;
  secret: string;
  signature: HookSignature;
  /** 只收这些事件（GitHub 的 X-GitHub-Event）；不填全收。 */
  events?: string[];
}

const NAME = /^[a-z][\w-]{0,63}$/i;
const MAX_BODY = 256 * 1024;
const MAX_TEXT = 20_000;

export function hooksFile(data: string) {
  return join(data, "hooks.json");
}
export function readHooks(data: string): Hook[] {
  return readJsonFile<Hook[]>(hooksFile(data), () => []);
}
/** 建一个 hook（同名的替换），返回它：密钥只在这时看得到（之后在 hooks.json 里，文件只有自己能读）。 */
export function addHook(data: string, h: Omit<Hook, "secret">): Hook {
  if (!NAME.test(h.name)) throw new Error(`hook 名字只能是字母开头的字母、数字、_ -：${h.name}`);
  const secret = h.signature === "standard" ? `whsec_${randomBytes(24).toString("base64")}` : randomBytes(24).toString("base64url");
  const hook = { ...h, secret };
  writeJsonFile(hooksFile(data), [...readHooks(data).filter((x) => x.name !== h.name), hook], 0o600);
  return hook;
}
export function removeHook(data: string, name: string): boolean {
  const all = readHooks(data);
  if (!all.some((h) => h.name === name)) return false;
  writeJsonFile(
    hooksFile(data),
    all.filter((h) => h.name !== name),
    0o600,
  );
  return true;
}

const eq = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** 按原始字节验签（先 parse 再序列化，字节会变）。 */
export function verify(h: Hook, headers: Record<string, string | string[] | undefined>, body: Buffer, now = Date.now()): boolean {
  const one = (k: string) => {
    const v = headers[k];
    return Array.isArray(v) ? v[0] : v;
  };
  if (h.signature === "bearer") return eq(Buffer.from(one("authorization") ?? ""), Buffer.from(`Bearer ${h.secret}`));
  if (h.signature === "github") {
    const want = `sha256=${createHmac("sha256", h.secret).update(body).digest("hex")}`;
    return eq(Buffer.from(one("x-hub-signature-256") ?? ""), Buffer.from(want));
  }
  // Standard Webhooks：webhook-id、webhook-timestamp（秒，5 分钟内）、webhook-signature（"v1,<base64>"，可能好几个）
  const id = one("webhook-id");
  const ts = one("webhook-timestamp");
  const sigs = one("webhook-signature");
  if (!id || !ts || !sigs || !/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(h.secret.replace(/^whsec_/, ""), "base64");
  const want = Buffer.from(createHmac("sha256", key).update(`${id}.${ts}.`).update(body).digest("base64"));
  return sigs.split(" ").some((s) => s.startsWith("v1,") && eq(Buffer.from(s.slice(3)), want));
}

export function webhookRoute(data: string): Route {
  return async (ctx) => {
    const m = /^\/hooks\/([^/]+)$/.exec(ctx.url.pathname);
    if (!m) return false;
    if (ctx.req.method !== "POST") return ctx.json(405, { error: "只收 POST" }), true;
    if (ctx.url.search) return ctx.json(400, { error: "不收放在地址里的参数（口令会进代理日志）" }), true;
    const hook = readHooks(data).find((h) => h.name === m[1]);
    const body = await ctx.body(MAX_BODY).catch(() => undefined);
    if (!body) return true; // 太大，已经回了 413
    if (!hook || !verify(hook, ctx.req.headers, body)) {
      ctx.fail();
      return ctx.json(401, { error: "签名不对" }), true;
    }
    if (!ctx.home.personas().some((p) => p.id === hook.persona)) {
      ctx.fail();
      return ctx.json(404, { error: `没有分身 ${hook.persona}` }), true;
    }
    const event = (ctx.req.headers["x-github-event"] as string | undefined) ?? undefined;
    if (hook.events && event && !hook.events.includes(event)) return ctx.json(202, { accepted: false, reason: "这个事件不收" }), true;
    const delivery = (ctx.req.headers["x-github-delivery"] ?? ctx.req.headers["webhook-id"] ?? ctx.req.headers["idempotency-key"]) as string | undefined;
    // 只按发送方给的投递编号去重（平台重投）；没给就不去重：门铃、重复的告警，内容一样也是又一次
    const id = !delivery ? randomUUID() : /^[\w.:-]{1,128}$/.test(delivery) ? delivery : createHash("sha256").update(delivery).digest("hex").slice(0, 32);
    const raw = body.toString("utf8");
    const text = `webhook ${hook.name}${event ? ` 事件 ${event}` : ""}\n${raw.length > MAX_TEXT ? raw.slice(0, MAX_TEXT) + `\n…（后面还有 ${raw.length - MAX_TEXT} 字没放进来）` : raw}`;
    const fresh = await ctx.home.send(ctx.home.ownerDm(hook.persona), text, { source: "event", external: true, mode: "followUp", msgId: `hook:${hook.name}:${id}` });
    ctx.json(202, { accepted: true, duplicate: !fresh });
    return true;
  };
}
