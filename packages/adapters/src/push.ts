/**
 * 推送通知：分身主动找主人（isProactive 的一轮）、有审批等主人批时，通知主人的设备。
 *   Web Push：控制台里点「在这台设备上收通知」订阅（VAPID 密钥第一次用时生成在 data/push/）。
 *     内容端到端加密到设备，推送服务（Apple/Google）看不到；审批通知带「这次可以 / 不行」两个按钮，
 *     锁屏上就能批（iPhone 的网页推送没有按钮，点开进控制台的审批页）。
 *     按钮用的凭证是对这一条审批的签名（只能批这一条，批过、过期就没用），随加密的通知送到设备上。
 *   ntfy（RETINUUM_NTFY_URL=https://ntfy.sh/<很长的随机主题>）：明文经过 ntfy 服务器，所以只发「有新消息 / #n 等你批」，
 *     不带内容；点开进控制台。
 * 只发通知，不收消息：回话在控制台或渠道里。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "@retinuum/core";
import type { ThreadKey } from "@retinuum/core";
import { isProactive, type Approval, type Home, type Route } from "@retinuum/home";
import * as webpush from "web-push";
import type { PushSubscription } from "web-push";

interface Keys {
  publicKey: string;
  privateKey: string;
  /** 审批按钮的签名密钥。 */
  secret: string;
}
interface Sub extends PushSubscription {
  device: string;
}

const TEXT_MAX = 180;

export interface PushOptions {
  data: string;
  /** 主人的联系方式（VAPID 要求一个 mailto: 或 https: 地址；推送服务出问题时联系用）。 */
  subject?: string;
  ntfyUrl?: string;
  /** 控制台的地址（通知点开去哪；ntfy 用）。 */
  consoleUrl?: string;
  log?: (s: string) => void;
  /** 测试用：替换真正的发送。 */
  send?: (sub: PushSubscription, payload: string) => Promise<void>;
  fetch?: typeof fetch;
}

export function startPush(home: Home, o: PushOptions): { route: Route; stop(): void; sign(key: ThreadKey, seq: number): string } {
  const dir = join(o.data, "push");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = o.log ?? (() => {});
  const keysFile = join(dir, "vapid.json");
  const subsFile = join(dir, "subscriptions.json");
  let keys = readJsonFile<Keys | undefined>(keysFile, () => undefined, log);
  if (!keys) {
    keys = { ...webpush.generateVAPIDKeys(), secret: randomBytes(32).toString("base64url") };
    writeJsonFile(keysFile, keys, 0o600);
  }
  const k = keys;
  const subs = () => readJsonFile<Sub[]>(subsFile, () => [], log);
  const sign = (key: ThreadKey, seq: number) => createHmac("sha256", k.secret).update(`${key.persona}/${key.thread}#${seq}`).digest("base64url");
  const send =
    o.send ??
    (async (sub: PushSubscription, payload: string) => {
      await webpush.sendNotification(sub, payload, { vapidDetails: { subject: o.subject ?? "mailto:owner@localhost", publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 3600, urgency: "high" });
    });

  const webPush = async (payload: object) => {
    for (const s of subs())
      await send(s, JSON.stringify(payload)).catch((err: { statusCode?: number; message?: string }) => {
        // 404/410：订阅没了（卸载、换浏览器），删掉
        if (err.statusCode === 404 || err.statusCode === 410) {
          writeJsonFile(
            subsFile,
            subs().filter((x) => x.endpoint !== s.endpoint),
            0o600,
          );
          log(`推送订阅失效，删掉了：${s.device}`);
        } else log(`推送没发出去（${s.device}）：${err.statusCode ?? ""} ${err.message ?? err}`);
      });
  };
  const ntfy = async (title: string, path: string) => {
    if (!o.ntfyUrl) return;
    const res = await (o.fetch ?? fetch)(o.ntfyUrl, {
      method: "POST",
      body: title,
      headers: { Title: "Retinuum", ...(o.consoleUrl ? { Click: `${o.consoleUrl.replace(/\/$/, "")}${path}` } : {}) },
    }).catch((err: Error) => ({ ok: false, status: err.message }));
    if (!res.ok) log(`ntfy 没发出去：${res.status}`);
  };

  const onApproval = (a: Approval) => {
    void webPush({ title: `#${a.n} 等你批：${a.name}`, body: a.reason.slice(0, TEXT_MAX), url: `/approve/${a.n}`, approval: { persona: a.key.persona, thread: a.key.thread, seq: a.seq, sig: sign(a.key, a.seq) } });
    void ntfy(`#${a.n} 等你批`, `/approve/${a.n}`);
  };
  const unsub = home.subscribe((e) => {
    if (e.type === "approval") onApproval(e.approval);
    else if (e.type === "turn-done" && isProactive(e.turn) && e.turn.text) {
      void webPush({ title: e.turn.key.persona, body: e.turn.text.slice(0, TEXT_MAX), url: "/" });
      void ntfy("有新消息", "/");
    }
  });

  const route: Route = async (ctx) => {
    if (!ctx.url.pathname.startsWith("/push/")) return false;
    const p = ctx.url.pathname;
    if (p === "/push/answer" && ctx.req.method === "POST") {
      // 锁屏按钮：不带令牌（service worker 拿不到），凭对这一条审批的签名
      let b: { persona?: string; thread?: string; seq?: number; sig?: string; choice?: string };
      try {
        b = JSON.parse((await ctx.body(4096)).toString("utf8"));
      } catch {
        return ctx.json(400, { error: "要 JSON" }), true;
      }
      const a = home.pending().find((x) => x.key.persona === b.persona && x.key.thread === b.thread && x.seq === b.seq);
      const want = a ? Buffer.from(sign(a.key, a.seq)) : Buffer.alloc(0);
      const got = Buffer.from(String(b.sig ?? ""));
      if (!a || want.length !== got.length || !timingSafeEqual(want, got) || (b.choice !== "once" && b.choice !== "deny")) {
        ctx.fail();
        return ctx.json(403, { error: "这条审批已经答过、过期了，或者凭证不对" }), true;
      }
      const r = await home.answerAsync(a.key, a.seq, b.choice);
      return ctx.json(r.ok ? 200 : 409, r.ok ? r : { error: `已经答过了（${r.was ?? "过期"}）` }), true;
    }
    const c = ctx.auth();
    if (!c || c.role !== "owner") return ctx.json(401, { error: "要主人的令牌" }), true;
    if (p === "/push/key" && ctx.req.method === "GET") return ctx.json(200, { key: k.publicKey }), true;
    if (p === "/push/subscribe" && ctx.req.method === "POST") {
      let s: PushSubscription;
      try {
        s = JSON.parse((await ctx.body(8192)).toString("utf8"));
      } catch {
        return ctx.json(400, { error: "要 JSON" }), true;
      }
      if (typeof s?.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string") return ctx.json(400, { error: "不是推送订阅" }), true;
      const sub: Sub = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, device: c.name };
      writeJsonFile(subsFile, [...subs().filter((x) => x.endpoint !== sub.endpoint), sub], 0o600);
      return ctx.json(200, { ok: true }), true;
    }
    return ctx.json(404, { error: "没有这个" }), true;
  };
  // sign 给 APNs（apns.ts）用：同一个签名，手机锁屏按钮也走 /push/answer
  return { route, stop: unsub, sign };
}
