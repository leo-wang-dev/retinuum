/**
 * APNs 直连（手机 App 的通知）：网关用主人自己的 .p8 密钥签 JWT（ES256），经 HTTP/2 直接发给苹果，不经 Expo 推送服务等第三方。
 *   RETINUUM_APNS_KEY_FILE=<.p8 路径> RETINUUM_APNS_KEY_ID=… RETINUUM_APNS_TEAM_ID=… RETINUUM_APNS_TOPIC=<App 的 bundle id>
 *   RETINUUM_APNS_ENV=sandbox|production（开发版 App 用 sandbox，默认）
 * 发的和 Web Push 一样：有审批等主人批（category APPROVAL，带对这一条审批的签名，和 push.ts 同一个签名：
 *   通知上的「这次可以 / 不行」直接调 /push/answer）；分身主动找主人的一轮（截断的文字）。
 * 注意：APNs 不是端到端加密，通知的标题和正文苹果看得到。
 * 设备的 APNs token：App POST /push/apns {token}（只认主人的令牌），存 data/push/apns.json（0600）。
 * 苹果说 token 失效（410、BadDeviceToken、Unregistered）就删掉。
 */
import { createPrivateKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";
import { join } from "node:path";
import { readJsonFile, writeJsonFile, type ThreadKey } from "@retinuum/core";
import { isProactive, type Approval, type Home, type Route } from "@retinuum/home";

export interface ApnsConfig {
  keyFile: string;
  keyId: string;
  teamId: string;
  /** App 的 bundle id。 */
  topic: string;
  production: boolean;
}

/** 四个环境变量都有才开；缺哪个返回 undefined（不开 APNs）。 */
export function apnsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ApnsConfig | undefined {
  const { RETINUUM_APNS_KEY_FILE: keyFile, RETINUUM_APNS_KEY_ID: keyId, RETINUUM_APNS_TEAM_ID: teamId, RETINUUM_APNS_TOPIC: topic } = env;
  if (!keyFile || !keyId || !teamId || !topic) return undefined;
  return { keyFile, keyId, teamId, topic, production: env.RETINUUM_APNS_ENV === "production" };
}

export interface ApnsOptions extends ApnsConfig {
  data: string;
  /** 审批签名（startPush 返回的 sign）。 */
  sign(key: ThreadKey, seq: number): string;
  log?: (s: string) => void;
  /** 测试用：换掉苹果的地址（如本机的 h2c 服务 http://127.0.0.1:端口）。 */
  origin?: string;
}

interface Device {
  token: string;
  device: string;
}

const TEXT_MAX = 180;
/** JWT 用 50 分钟换一次（苹果要求 20–60 分钟之间）。 */
const JWT_TTL = 50 * 60_000;
const TOKEN = /^[0-9a-f]{32,200}$/i;

const b64url = (x: string | Buffer) => Buffer.from(x).toString("base64url");

/** ES256 JWT：头 {alg, kid}，内容 {iss: team id, iat}。 */
export function apnsJwt(key: KeyObject, keyId: string, teamId: string, now = Date.now()): string {
  const head = `${b64url(JSON.stringify({ alg: "ES256", kid: keyId }))}.${b64url(JSON.stringify({ iss: teamId, iat: Math.floor(now / 1000) }))}`;
  return `${head}.${b64url(cryptoSign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }))}`;
}

export function startApns(home: Home, o: ApnsOptions): { route: Route; stop(): void } {
  const dir = join(o.data, "push");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "apns.json");
  const log = o.log ?? (() => {});
  const key = createPrivateKey(readFileSync(o.keyFile, "utf8"));
  const origin = o.origin ?? (o.production ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com");
  const devices = () => readJsonFile<Device[]>(file, () => [], log);
  const drop = (token: string) => writeJsonFile(file, devices().filter((d) => d.token !== token), 0o600);

  let jwt: { value: string; at: number } | undefined;
  const bearer = () => {
    if (!jwt || Date.now() - jwt.at > JWT_TTL) jwt = { value: apnsJwt(key, o.keyId, o.teamId), at: Date.now() };
    return jwt.value;
  };
  let session: ClientHttp2Session | undefined;
  const sessionOf = () => {
    if (session && !session.closed && !session.destroyed) return session;
    const s = connect(origin);
    s.on("error", (err) => log(`APNs 连接出错：${err.message}`));
    s.on("close", () => session === s && (session = undefined));
    s.on("goaway", () => session === s && (session = undefined));
    s.unref();
    return (session = s);
  };

  const sendOne = (d: Device, payload: object, type: "alert") =>
    new Promise<void>((ok) => {
      const req = sessionOf().request({
        ":method": "POST",
        ":path": `/3/device/${d.token}`,
        authorization: `bearer ${bearer()}`,
        "apns-topic": o.topic,
        "apns-push-type": type,
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
        "content-type": "application/json",
      });
      let status = 0;
      let body = "";
      req.setEncoding("utf8");
      req.on("response", (h) => (status = Number(h[":status"])));
      req.on("data", (c: string) => (body += c));
      req.setTimeout(15_000, () => req.close());
      req.on("error", (err) => (log(`APNs 没发出去（${d.device}）：${err.message}`), ok()));
      req.on("close", () => {
        let reason = "";
        try {
          reason = JSON.parse(body).reason ?? "";
        } catch {}
        if (status === 200) return ok();
        if (status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") {
          drop(d.token);
          log(`APNs token 失效，删掉了：${d.device}`);
        } else {
          if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") jwt = undefined;
          log(`APNs 没发出去（${d.device}）：${status || "没回应"} ${reason}`);
        }
        ok();
      });
      req.end(JSON.stringify(payload));
    });
  const push = async (payload: object) => {
    for (const d of devices()) await sendOne(d, payload, "alert");
  };

  const onApproval = (a: Approval) =>
    // 自定义数据放在 body 里：expo-notifications 在 iOS 上把它当通知的 data
    void push({
      aps: { alert: { title: `#${a.n} 等你批：${a.name}`, body: a.reason.slice(0, TEXT_MAX) }, sound: "default", category: "APPROVAL" },
      body: { url: `/approve/${a.n}`, approval: { persona: a.key.persona, thread: a.key.thread, seq: a.seq, sig: o.sign(a.key, a.seq) } },
    });
  const unsub = home.subscribe((e) => {
    if (e.type === "approval") onApproval(e.approval);
    else if (e.type === "turn-done" && isProactive(e.turn) && e.turn.text) void push({ aps: { alert: { title: e.turn.key.persona, body: "有新消息" }, sound: "default" }, body: { url: "/" } }); // APNs 不是端到端加密：和 ntfy 一样不带内容
  });

  const route: Route = async (ctx) => {
    if (ctx.url.pathname !== "/push/apns") return false;
    const c = ctx.auth();
    // 只认主人的令牌：登记了就收得到审批通知，里面带 /push/answer 的签名，等于能批（设备节点的令牌不行）
    if (!c || c.role !== "owner") return ctx.json(401, { error: "要主人的令牌" }), true;
    if (ctx.req.method !== "POST") return ctx.json(405, { error: "用 POST" }), true;
    let token: unknown;
    try {
      token = JSON.parse((await ctx.body(4096)).toString("utf8")).token;
    } catch {
      return ctx.json(400, { error: "要 JSON {token}" }), true;
    }
    if (typeof token !== "string" || !TOKEN.test(token)) return ctx.json(400, { error: "不是 APNs 设备 token（十六进制）" }), true;
    // 同一台设备换了 token（重装 App）：旧的换掉
    writeJsonFile(file, [...devices().filter((d) => d.token !== token && d.device !== c.name), { token, device: c.name }], 0o600);
    return ctx.json(200, { ok: true }), true;
  };
  return {
    route,
    stop() {
      unsub();
      session?.close();
    },
  };
}
