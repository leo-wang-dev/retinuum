import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { clientIp, connectGateway, openClients, serveGateway, startHome, type HomeEvent, type Route } from "../src/index.ts";

const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
const llmOf = (brain: (ctx: Context) => string | AssistantMessage): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx) {
    const r = brain(ctx);
    return typeof r === "string" ? fauxAssistantMessage(r) : r;
  },
});
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

async function boot(brain: (ctx: Context) => string | AssistantMessage, routes: Route[] = []) {
  const data = await mkdtemp(join(tmpdir(), "rt-gwr-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
  const clients = openClients(data, "owner-token");
  const gw = await serveGateway(home, { token: "owner-token", clients, routes });
  const url = `ws://127.0.0.1:${gw.port}`;
  return { home, gw, url, data, clients, done: async () => (await gw.close(), await home.stop()) };
}

describe("gateway roles", () => {
  it("an adapter only reaches threads under its prefix; trust, source and taint are set by the gateway, not by the client", async () => {
    const b = await boot(() => "好");
    const token = b.clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    const a = await connectGateway(b.url, token);
    const forged = { persona: "main", thread: "owner-dm", trust: { kind: "owner" as const, id: "leo" } };
    await expect(a.send(forged, "冒充主人私聊")).rejects.toThrow("mcp-");
    // 送来的 trust 说自己是访客、来源说是主人：都不算，按令牌的范围来
    await a.send({ persona: "main", thread: "mcp-claude", trust: { kind: "visitor", id: "x" } }, "帮我看下日程", { source: "owner", external: false, msgId: "m1" });
    await until(() => b.home.recentTurns().some((t) => t.key.thread === "mcp-claude"));
    const t = b.home.recentTurns().find((x) => x.key.thread === "mcp-claude")!;
    expect(t.key.trust).toEqual(b.home.ownerDm("main").trust);
    expect(t.sources).toEqual(["event"]);
    expect(t.msgIds).toEqual(["mcp:m1"]);
    await expect(a.send({ persona: "main", thread: "mcp-claude", trust: t.key.trust }, "x", { msgId: "bad id\n" + "x".repeat(200) })).rejects.toThrow("msgId");
    await expect(a.answerAsync(t.key, 1, "once")).rejects.toThrow("不能");
    await expect(a.newPersona("evil", "x")).rejects.toThrow("不能");
    await a.stop();
    await b.done();
  });

  it("an adapter sees only its own threads' events, and an approval there only as a bare notice; the owner sees everything", async () => {
    let step = 0;
    const b = await boot((ctx) => {
      const last = JSON.stringify(ctx.messages.at(-1)?.content ?? "");
      if (last.includes("主人私聊")) return "主人的秘密回复";
      if (ctx.messages.at(-1)?.role !== "toolResult") return ++step < 99 ? call("bash", { command: "echo 秘密参数" }) : "好";
      return "跑完了";
    });
    const token = b.clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    const seen: HomeEvent[] = [];
    const a = await connectGateway(b.url, token);
    a.subscribe((e) => seen.push(e));
    const owner = await connectGateway(b.url, "owner-token");
    const ownerSeen: HomeEvent[] = [];
    owner.subscribe((e) => ownerSeen.push(e));
    await owner.send(owner.ownerDm("main"), "主人私聊");
    await a.send({ persona: "main", thread: "mcp-claude", trust: { kind: "owner", id: "" } }, "跑个命令");
    await until(() => ownerSeen.some((e) => e.type === "approval"));
    await until(() => seen.some((e) => e.type === "notice"));
    const text = JSON.stringify(seen);
    expect(text).not.toContain("主人的秘密回复");
    expect(text).not.toContain("owner-dm");
    // 自己那条线的工具调用看得到（是它发起的）；审批请求本身不给（不能自己批）
    expect(seen.some((e) => e.type === "approval" || (e.type === "event" && e.event.type.startsWith("approval/")))).toBe(false);
    expect(seen.find((e) => e.type === "notice")).toMatchObject({ text: expect.stringContaining("在等主人批") });
    expect(a.pending()).toEqual([]);
    const p = owner.pending()[0]!;
    await owner.answerAsync(p.key, p.seq, "deny");
    await a.stop();
    await owner.stop();
    await b.done();
  });

  it("adapters get an allowlist: never the snapshot (system prompt, facts, paths); a visitor adapter never sees tool calls or approval args", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "跑完了" : call("bash", { command: "echo 秘密参数" })));
    const seenV: HomeEvent[] = [];
    const seenO: HomeEvent[] = [];
    const v = await connectGateway(b.url, b.clients.add("shop", "adapter", { threadPrefix: "shop-", trust: "visitor" }));
    const o = await connectGateway(b.url, b.clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" }));
    v.subscribe((e) => seenV.push(e));
    o.subscribe((e) => seenO.push(e));
    await v.send({ persona: "main", thread: "shop-u1", trust: { kind: "visitor", id: "x" } }, "跑个命令");
    await o.send({ persona: "main", thread: "mcp-c", trust: { kind: "owner", id: "" } }, "跑个命令");
    await until(() => b.home.pending().length === 2);
    for (const p of b.home.pending()) await b.home.answerAsync(p.key, p.seq, "deny");
    await until(() => seenV.some((e) => e.type === "turn-done") && seenO.some((e) => e.type === "turn-done"));
    const all = JSON.stringify([seenV, seenO]);
    expect(all).not.toContain("你运行在 Retinuum 上");
    expect(all).not.toContain("context/snapshot");
    expect(JSON.stringify(seenV)).not.toContain("秘密参数");
    expect(seenV.some((e) => e.type === "notice")).toBe(true);
    // 主人域的 adapter 看得到自己线上的工具调用和结果（ACP 要显示）
    expect(seenO.some((e) => e.type === "event" && e.event.type === "tool/call")).toBe(true);
    expect(seenO.some((e) => e.type === "event" && e.event.type === "tool/result")).toBe(true);
    await v.stop();
    await o.stop();
    await b.done();
  });

  it("thread prefixes can't overlap: not another client's, not the owner-token defaults (openai-, a2a-), owner-dm or channel threads", async () => {
    const b = await boot(() => "好");
    b.clients.add("shop", "adapter", { threadPrefix: "shop-", trust: "visitor" });
    for (const p of ["shop-", "shop-b-", "a2a-", "a2a-peer-", "openai-x-", "owner-", "feishu-", "wecom-dm-"]) expect(() => b.clients.add("x", "adapter", { threadPrefix: p, trust: "visitor" }), p).toThrow("前缀");
    b.clients.add("shopb", "adapter", { threadPrefix: "shopb-", trust: "visitor" });
    b.clients.add("shop", "adapter", { threadPrefix: "shop-", trust: "owner" }, { replace: true }); // 换掉自己那把不算撞
    await b.done();
  });

  it("overlapping prefixes already in clients.json: a thread belongs to the longest matching prefix; the shorter one can't act there", async () => {
    const b = await boot(() => "好");
    const ta = b.clients.add("pa", "adapter", { threadPrefix: "peer-", trust: "visitor" });
    const tb = b.clients.add("pb", "adapter", { threadPrefix: "peerb-", trust: "visitor" });
    // 改成旧版本留下的重叠前缀（直接写文件，绕过 add 的检查）
    const file = join(b.data, "clients.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"peerb-"', '"peer-b-"'));
    const a = await connectGateway(b.url, ta);
    const bb = await connectGateway(b.url, tb);
    await expect(a.send({ persona: "main", thread: "peer-b-x", trust: { kind: "visitor", id: "x" } }, "冒充 B")).rejects.toThrow("pb");
    await bb.send({ persona: "main", thread: "peer-b-x", trust: { kind: "visitor", id: "x" } }, "我是 B");
    await a.send({ persona: "main", thread: "peer-a", trust: { kind: "visitor", id: "x" } }, "我是 A");
    await until(() => b.home.recentTurns().length === 2);
    expect(b.home.recentTurns().find((t) => t.key.thread === "peer-b-x")!.key.trust).toEqual({ kind: "visitor", id: "pb:x" });
    await a.stop();
    await bb.stop();
    await b.done();
  });

  it("a visitor-scoped adapter's threads are visitor threads, one per name under the prefix", async () => {
    const b = await boot(() => "你好");
    const token = b.clients.add("openai-shop", "adapter", { threadPrefix: "shop-", trust: "visitor" });
    const a = await connectGateway(b.url, token);
    await a.send({ persona: "main", thread: "shop-u42", trust: { kind: "owner", id: "leo" } }, "在吗");
    await until(() => b.home.recentTurns().some((t) => t.key.thread === "shop-u42"));
    const t = b.home.recentTurns().find((x) => x.key.thread === "shop-u42")!;
    expect(t.key.trust).toEqual({ kind: "visitor", id: "openai-shop:u42" });
    expect(t.sources).toEqual(["channel"]);
    await a.stop();
    await b.done();
  });

  it("revoking a client cuts its live connection; a node can't send; only the owner can read threads and history", async () => {
    const b = await boot(() => "好");
    const tok = b.clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    let closed = "";
    const a = await connectGateway(b.url, tok, { onClose: (why) => (closed = why) });
    const node = await connectGateway(b.url, b.clients.add("phone", "node"));
    await expect(node.send(node.ownerDm("main"), "x")).rejects.toThrow("设备节点");
    const owner = await connectGateway(b.url, "owner-token");
    await owner.send(owner.ownerDm("main"), "你好");
    await until(() => b.home.recentTurns().length === 1);
    // 读接口：直接发帧
    const raw = new WebSocket(b.url);
    const got: any[] = [];
    raw.addEventListener("message", (m) => got.push(JSON.parse(String(m.data))));
    await new Promise((r) => raw.addEventListener("open", r));
    raw.send(JSON.stringify({ type: "hello", token: "owner-token" }));
    await until(() => got.some((m) => m.type === "ready"));
    raw.send(JSON.stringify({ id: 1, type: "threads" }));
    raw.send(JSON.stringify({ id: 2, type: "history", persona: "main", thread: "owner-dm", limit: 50 }));
    raw.send(JSON.stringify({ id: 3, type: "history", persona: "main", thread: "../../etc/passwd" }));
    await until(() => got.filter((m) => m.type === "reply").length === 3);
    expect(got.find((m) => m.id === 1).value).toContainEqual(expect.objectContaining({ persona: "main", thread: "owner-dm" }));
    expect(got.find((m) => m.id === 2).value.some((e: any) => e.type === "inbox/received" && e.text === "你好")).toBe(true);
    expect(got.find((m) => m.id === 3).ok).toBe(false);
    expect(got.find((m) => m.type === "ready")).toMatchObject({ role: "owner", protocol: 2 });
    // adapter 读不了
    const ra = new WebSocket(b.url);
    const gotA: any[] = [];
    ra.addEventListener("message", (m) => gotA.push(JSON.parse(String(m.data))));
    await new Promise((r) => ra.addEventListener("open", r));
    b.clients.revoke("mcp");
    await until(() => closed.includes("revoked"), 5000);
    const tok2 = b.clients.add("mcp2", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    ra.send(JSON.stringify({ type: "hello", token: tok2 }));
    await until(() => gotA.some((m) => m.type === "ready"));
    ra.send(JSON.stringify({ id: 1, type: "history", persona: "main", thread: "owner-dm" }));
    await until(() => gotA.some((m) => m.type === "reply"));
    expect(gotA.find((m) => m.type === "reply").ok).toBe(false);
    expect(gotA.find((m) => m.type === "ready").data).toBeUndefined();
    raw.close();
    ra.close();
    await a.stop();
    await node.stop();
    await owner.stop();
    await b.done();
  }, 20_000);

  it("HTTP on the same port: routes get the caller from the Bearer token; 20 bad tokens in a minute → bad ones get 429, valid tokens still work (HTTP and WebSocket)", async () => {
    const route: Route = (ctx) => {
      if (ctx.url.pathname !== "/whoami") return false;
      const c = ctx.auth();
      ctx.json(c ? 200 : 401, c ? { name: c.name, role: c.role } : { error: "no" });
      return true;
    };
    const b = await boot(() => "好", [route]);
    const base = `http://127.0.0.1:${b.gw.port}`;
    expect(await (await fetch(`${base}/whoami`, { headers: { authorization: "Bearer owner-token" } })).json()).toEqual({ name: "owner", role: "owner" });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    for (let i = 0; i < 20; i++) expect((await fetch(`${base}/whoami`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const r = await fetch(`${base}/whoami`, { headers: { authorization: "Bearer wrong" } });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    // 经代理时大家都是 127.0.0.1：带对的令牌照样进得来（令牌 192 位随机，猜不中；限流只为挡噪音）
    expect((await fetch(`${base}/whoami`, { headers: { authorization: "Bearer owner-token" } })).status).toBe(200);
    const owner = await connectGateway(b.url, "owner-token");
    await expect(connectGateway(b.url, "wrong")).rejects.toThrow();
    await owner.stop();
    await b.done();
  });

  it("behind a reverse proxy (RETINUUM_TRUST_PROXY=1) the limit is per right-most X-Forwarded-For hop; a forged left hop does not dodge it", async () => {
    const route: Route = (ctx) => {
      if (ctx.url.pathname !== "/whoami") return false;
      ctx.json(ctx.auth() ? 200 : 401, {});
      return true;
    };
    process.env.RETINUUM_TRUST_PROXY = "1";
    const b = await boot(() => "好", [route]);
    try {
      const base = `http://127.0.0.1:${b.gw.port}/whoami`;
      const as = (xff: string, token = "wrong") => fetch(base, { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": xff } });
      for (let i = 0; i < 20; i++) expect((await as(`10.9.9.${i}, 100.64.0.7`)).status).toBe(401);
      // 超限后错的令牌一律 429（换左边那段也躲不掉），对的令牌照样能进（第 11 块评审：限流不锁对的令牌）
      expect((await as("1.2.3.4, 100.64.0.7")).status).toBe(429);
      expect((await as("100.64.0.7", "owner-token")).status).toBe(200);
      expect((await as("100.64.0.8")).status).toBe(401);
    } finally {
      delete process.env.RETINUUM_TRUST_PROXY;
      await b.done();
    }
  });
  it("X-Forwarded-For counts only when the socket peer is loopback (the proxy on this machine); otherwise it's the socket address", () => {
    const req = (remoteAddress: string, xff?: string) => ({ headers: xff ? { "x-forwarded-for": xff } : {}, socket: { remoteAddress } }) as unknown as IncomingMessage;
    process.env.RETINUUM_TRUST_PROXY = "1";
    try {
      expect(clientIp(req("127.0.0.1", "1.2.3.4, 100.64.0.7"))).toBe("100.64.0.7");
      expect(clientIp(req("::1", "100.64.0.7"))).toBe("100.64.0.7");
      expect(clientIp(req("::ffff:127.0.0.1", "100.64.0.7"))).toBe("100.64.0.7");
      expect(clientIp(req("192.168.1.20", "100.64.0.7"))).toBe("192.168.1.20"); // 直接连进来的（gateway --host 0.0.0.0）：头是它自己写的
      expect(clientIp(req("127.0.0.1"))).toBe("127.0.0.1");
    } finally {
      delete process.env.RETINUUM_TRUST_PROXY;
    }
    expect(clientIp(req("127.0.0.1", "100.64.0.7"))).toBe("127.0.0.1");
  });
});
