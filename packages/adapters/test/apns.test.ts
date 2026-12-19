import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { createServer, type Http2Server } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { openClients, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { apnsConfigFromEnv, startApns, startPush } from "../src/index.ts";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

const GOOD = "a".repeat(64);
const GONE = "b".repeat(64);
const BAD = "c".repeat(64);

describe("apns", () => {
  it("config comes from env only when all four are set; sandbox unless production", () => {
    expect(apnsConfigFromEnv({ RETINUUM_APNS_KEY_FILE: "/k.p8", RETINUUM_APNS_KEY_ID: "K", RETINUUM_APNS_TEAM_ID: "T" })).toBeUndefined();
    expect(apnsConfigFromEnv({ RETINUUM_APNS_KEY_FILE: "/k.p8", RETINUUM_APNS_KEY_ID: "K", RETINUUM_APNS_TEAM_ID: "T", RETINUUM_APNS_TOPIC: "app.x" })).toMatchObject({ production: false });
    expect(apnsConfigFromEnv({ RETINUUM_APNS_KEY_FILE: "/k.p8", RETINUUM_APNS_KEY_ID: "K", RETINUUM_APNS_TEAM_ID: "T", RETINUUM_APNS_TOPIC: "app.x", RETINUUM_APNS_ENV: "production" })).toMatchObject({ production: true });
  });

  it("devices register tokens; approvals go out over HTTP/2 with an ES256 JWT and a signature /push/answer accepts; dead tokens are removed", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-apns-"));
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const keyFile = join(data, "AuthKey_TEST.p8");
    await writeFile(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
    // 假的 APNs：h2c，记下请求；GONE 回 410，BAD 回 400 BadDeviceToken
    const got: { path: string; headers: Record<string, unknown>; body: any }[] = [];
    const apple: Http2Server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ path: String(req.headers[":path"]), headers: req.headers, body: JSON.parse(body) });
        const token = String(req.headers[":path"]).split("/").pop();
        if (token === GONE) res.writeHead(410).end(JSON.stringify({ reason: "Unregistered" }));
        else if (token === BAD) res.writeHead(400).end(JSON.stringify({ reason: "BadDeviceToken" }));
        else res.writeHead(200).end();
      });
    });
    await new Promise<void>((ok) => apple.listen(0, "127.0.0.1", ok));
    const origin = `http://127.0.0.1:${(apple.address() as { port: number }).port}`;

    let step = 0;
    const brain = (ctx: Context) => {
      if (ctx.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("跑完了");
      return ++step === 1 ? fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }, { id: "c1" }), { stopReason: "toolUse" }) : fauxAssistantMessage("好");
    };
    const home = await startHome({ data, ownerId: "leo", inbox: { debounceMs: 0 }, tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async (c) => brain(c) } });
    const push = startPush(home, { data, send: async () => {} });
    const apns = startApns(home, { data, keyFile, keyId: "KEY123", teamId: "TEAM456", topic: "dev.retinuum.app", production: false, sign: push.sign, origin });
    const clients = openClients(data, "owner-token");
    const nodeTok = clients.add("iphone-node", "node");
    const adapterTok = clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    const gw = await serveGateway(home, { token: "owner-token", clients, routes: [apns.route, push.route] });
    const reg = (tok: string, token: string) => fetch(`http://127.0.0.1:${gw.port}/push/apns`, { method: "POST", body: JSON.stringify({ token }), headers: { authorization: `Bearer ${tok}` } });
    expect((await reg(adapterTok, GOOD)).status).toBe(401);
    expect((await reg("owner-token", "not hex")).status).toBe(400);
    expect((await reg(nodeTok, GOOD)).status).toBe(401); // 设备节点的令牌不行：收到审批通知就拿到了 /push/answer 的签名
    expect((await reg(clients.add("iphone", "owner"), GOOD)).status).toBe(200);
    expect((await reg("owner-token", GONE)).status).toBe(200);
    expect((await reg(clients.add("ipad", "owner"), BAD)).status).toBe(200);
    expect((await stat(join(data, "push", "apns.json"))).mode & 0o777).toBe(0o600);

    await home.send({ persona: "main", thread: "group-x", trust: { kind: "group", id: "g" } }, "帮我跑一下", { source: "channel", external: true });
    await until(() => got.length === 3);
    const ok = got.find((g) => g.path === `/3/device/${GOOD}`)!;
    expect(ok.headers["apns-topic"]).toBe("dev.retinuum.app");
    expect(ok.headers["apns-push-type"]).toBe("alert");
    expect(ok.body.aps.category).toBe("APPROVAL");
    expect(ok.body.aps.alert.title).toContain("等你批");
    // JWT：ES256，kid / iss 对，签名用公钥验得过
    const [h, c, s] = String(ok.headers.authorization).replace(/^bearer /, "").split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY123" });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toMatchObject({ iss: "TEAM456" });
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"))).toBe(true);
    // 同一个 JWT 复用（50 分钟内不换）
    expect(new Set(got.map((g) => g.headers.authorization)).size).toBe(1);
    // 失效的两个被删
    const left = () => JSON.parse(readFileSync(join(data, "push", "apns.json"), "utf8")) as { token: string; device: string }[];
    await until(() => left().length === 1);
    expect(left()).toEqual([{ token: GOOD, device: "iphone" }]);
    // 锁屏按钮：通知里的签名 /push/answer 认
    const res = await fetch(`http://127.0.0.1:${gw.port}/push/answer`, { method: "POST", body: JSON.stringify({ ...ok.body.body.approval, choice: "once" }) });
    expect(res.status).toBe(200);
    await until(() => home.recentTurns().some((t) => t.text === "跑完了"));

    apns.stop();
    push.stop();
    await gw.close();
    await home.stop();
    await new Promise((ok) => apple.close(ok));
  });
});
