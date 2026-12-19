import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type Context } from "@earendil-works/pi-ai";
import { openClients, serveGateway, startHome, type Home } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { a2aRoute, openaiRoute } from "../src/index.ts";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

/** brain 可以返回 Promise：测试里用它卡住一轮。 */
async function boot(brain: (ctx: Context, signal?: AbortSignal) => string | Promise<string> = () => "好的", o: { waitMs?: number; pingMs?: number } = {}) {
  const data = await mkdtemp(join(tmpdir(), "rt-oai-"));
  let calls = 0;
  const home = await startHome({
    data,
    ownerId: "leo",
    inbox: { debounceMs: 0 },
    tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")),
    llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async (ctx, { signal }) => {
        calls++;
        const text = await brain(ctx, signal);
        return signal?.aborted ? fauxAssistantMessage("", { stopReason: "aborted" }) : fauxAssistantMessage(text);
      },
    },
  });
  const clients = openClients(data, "owner-token");
  const gw = await serveGateway(home, { token: "owner-token", clients, routes: [openaiRoute(o), a2aRoute()] });
  const base = `http://127.0.0.1:${gw.port}`;
  const post = (token: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/chat/completions`, { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } });
  return { home, clients, base, post, calls: () => calls, done: async () => (await gw.close(), await home.stop()) };
}
/** 跑 201 个别的轮（10 条线并着跑，快一些），把最近做完的轮（留 200 个）挤满。 */
async function crowdOut(home: Home) {
  const run = async (thread: string, n: number) => {
    const key = { persona: "main", thread, trust: home.ownerDm("main").trust };
    for (let i = 0; i < n; i++) {
      const done = new Promise<void>((ok) => {
        const off = home.subscribe((e) => e.type === "turn-done" && e.turn.key.thread === thread && (off(), ok()));
      });
      await home.send(key, `第 ${i} 件`, { source: "owner" });
      await done;
    }
  };
  await Promise.all(Array.from({ length: 10 }, (_, i) => run(`crowd-${i}`, i ? 20 : 21)));
}
const ask = (text: string, extra: Record<string, unknown> = {}) => ({ model: "retinuum/main", messages: [{ role: "user", content: "旧的一句" }, { role: "assistant", content: "旧回答" }, { role: "user", content: text }], ...extra });

describe("openai-compatible", () => {
  it("lists personas as models; a bad token is 401; a node token is 403", async () => {
    const b = await boot();
    const r = await fetch(`${b.base}/v1/models`, { headers: { authorization: "Bearer owner-token" } });
    expect(await r.json()).toEqual({ object: "list", data: [{ id: "retinuum/main", object: "model", created: 0, owned_by: "retinuum" }] });
    const bad = await fetch(`${b.base}/v1/models`, { headers: { authorization: "Bearer nope" } });
    expect(bad.status).toBe(401);
    expect((await bad.json()).error.code).toBe("invalid_api_key");
    const node = b.clients.add("phone", "node");
    expect((await b.post(node, ask("hi"))).status).toBe(403);
    await b.done();
  });

  it("owner token → owner domain, owner's own words, thread openai-<user>; only the last user message is sent", async () => {
    const seen: string[] = [];
    const b = await boot((ctx) => (seen.push(JSON.stringify(ctx.messages.at(-1)?.content)), "主人好"));
    const r = await b.post("owner-token", ask("今天几号", { user: "webui" }));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ object: "chat.completion", model: "retinuum/main", choices: [{ index: 0, message: { role: "assistant", content: "主人好" }, finish_reason: "stop" }] });
    const t = b.home.recentTurns()[0]!;
    expect(t.key.thread).toBe("openai-webui");
    expect(t.key.trust).toEqual(b.home.ownerDm("main").trust);
    expect(t.sources).toEqual(["owner"]);
    expect(seen.join()).toContain("今天几号");
    expect(seen.join()).not.toContain("旧的一句");
    await b.done();
  });

  it("visitor-scoped token → visitor trust under its own prefix, counted as an outside channel message", async () => {
    const b = await boot(() => "你好访客");
    const tok = b.clients.add("plat", "adapter", { threadPrefix: "plat-", trust: "visitor" });
    const r = await b.post(tok, ask("你是谁"));
    expect((await r.json()).choices[0].message.content).toBe("你好访客");
    const t = b.home.recentTurns()[0]!;
    expect(t.key.thread).toBe("plat-default");
    expect(t.key.trust).toEqual({ kind: "visitor", id: "plat:default" });
    expect(t.sources).toEqual(["channel"]);
    // owner-scoped adapter: owner trust but tainted (event), not owner's words
    const mcp = b.clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    await b.post(mcp, ask("看下日程", { user: "cc" }));
    const m = b.home.recentTurns().find((x) => x.key.thread === "mcp-cc")!;
    expect(m.key.trust).toEqual(b.home.ownerDm("main").trust);
    expect(m.sources).toEqual(["event"]);
    await b.done();
  });

  it("refuses tools, images, bad user, unknown model", async () => {
    const b = await boot();
    const tools = await b.post("owner-token", ask("x", { tools: [{ type: "function", function: { name: "f" } }] }));
    expect(tools.status).toBe(400);
    expect((await tools.json()).error.code).toBe("unsupported_parameter");
    const img = await b.post("owner-token", { messages: [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:x" } }] }] });
    expect(img.status).toBe(400);
    expect((await b.post("owner-token", ask("x", { user: "../owner-dm" }))).status).toBe(400);
    const nomodel = await b.post("owner-token", ask("x", { model: "retinuum/nobody" }));
    expect(nomodel.status).toBe(404);
    expect((await nomodel.json()).error.code).toBe("model_not_found");
    expect(b.calls()).toBe(0);
    // 文字片段可以
    const parts = await b.post("owner-token", { model: "main", messages: [{ role: "user", content: [{ type: "text", text: "片段" }] }] });
    expect(parts.status).toBe(200);
    await b.done();
  });

  it("same Idempotency-Key replays the same answer without a second turn; the same key on another user's thread is a separate request", async () => {
    let n = 0;
    const b = await boot(() => `第${++n}次`);
    const first = await (await b.post("owner-token", ask("算一下"), { "idempotency-key": "k-1" })).json();
    const again = await (await b.post("owner-token", ask("算一下"), { "idempotency-key": "k-1" })).json();
    expect(first.choices[0].message.content).toBe("第1次");
    expect(again.choices[0].message.content).toBe("第1次");
    expect(b.calls()).toBe(1);
    const other = await (await b.post("owner-token", ask("算一下", { user: "u2" }), { "idempotency-key": "k-1" })).json();
    expect(other.choices[0].message.content).toBe("第2次");
    expect(b.calls()).toBe(2);
    expect((await b.post("owner-token", ask("x"), { "idempotency-key": "bad key!" })).status).toBe(400);
    await b.done();
  });

  it("a retry after the original turn left recentTurns (200 later) answers from the thread's log, promptly and without a new turn (OpenAI and A2A)", async () => {
    let n = 0;
    const b = await boot(() => `第${++n}次`, { waitMs: 3000 });
    const first = await (await b.post("owner-token", ask("算一下"), { "idempotency-key": "k-old" })).json();
    expect(first.choices[0].message.content).toBe("第1次");
    const a2a = (id: string) => fetch(`${b.base}/a2a`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "message/send", params: { message: { messageId: "old-1", parts: [{ kind: "text", text: "你好" }] } } }), headers: { authorization: "Bearer owner-token" } }).then((r) => r.json());
    expect((await a2a("1")).result.status).toMatchObject({ state: "completed", message: { parts: [{ text: "第2次" }] } });
    await crowdOut(b.home);
    expect(b.home.recentTurns().some((t) => t.msgIds.includes("owner:openai:k-old") || t.msgIds.includes("owner:a2a:old-1"))).toBe(false);
    const calls = b.calls();
    const again = await b.post("owner-token", ask("算一下"), { "idempotency-key": "k-old" });
    expect(again.status).toBe(200);
    expect((await again.json()).choices[0].message.content).toBe("第1次");
    expect((await a2a("2")).result.status).toMatchObject({ state: "completed", message: { parts: [{ text: "第2次" }] } });
    expect(b.calls()).toBe(calls);
    await b.done();
  }, 60_000);

  it("a token revoked while its request waits gets 401, not the answer (stream: an error event)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "机密回答"));
    const tok = b.clients.add("plat", "adapter", { threadPrefix: "plat-", trust: "visitor" });
    const r = b.post(tok, ask("问", { user: "a" }));
    const s = b.post(tok, ask("问", { user: "b", stream: true }));
    await until(() => b.calls() === 2);
    b.clients.revoke("plat");
    release();
    const res = await r;
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("机密回答");
    const body = await (await s).text();
    expect(body).not.toContain("机密回答");
    expect(body).toContain("invalid_api_key");
    await b.done();
  });

  it("a second request on a busy thread is 409; another thread is fine", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async (ctx) => (JSON.stringify(ctx.messages.at(-1)?.content).includes("慢") ? (await gate, "慢的做完了") : "快"));
    const slow = b.post("owner-token", ask("慢"));
    await until(() => b.calls() === 1);
    const busy = await b.post("owner-token", ask("插一句"));
    expect(busy.status).toBe(409);
    expect((await busy.json()).error.code).toBe("thread_busy");
    expect((await b.post("owner-token", ask("别的线", { user: "other" }))).status).toBe(200);
    release();
    expect((await (await slow).json()).choices[0].message.content).toBe("慢的做完了");
    await b.done();
  });

  it("streams SSE: pings while waiting, then the whole answer in one chunk, a stop chunk and [DONE]", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "整段回复"), { pingMs: 30 });
    const r = await b.post("owner-token", ask("流式", { stream: true }));
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    setTimeout(release, 150);
    const body = await r.text();
    expect(body).toContain(": ping\n\n");
    const data = body.split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1).map((d) => JSON.parse(d));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ object: "chat.completion.chunk", choices: [{ delta: { role: "assistant", content: "整段回复" }, finish_reason: null }] });
    expect(chunks[1].choices[0]).toEqual({ index: 0, delta: {}, finish_reason: "stop" });
    await b.done();
  });

  it("timeout → 504 (non-stream) and error + [DONE] (stream)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "晚了"), { waitMs: 100 });
    const r = await b.post("owner-token", ask("慢"));
    expect(r.status).toBe(504);
    expect((await r.json()).error.code).toBe("timeout");
    const s = await (await b.post("owner-token", ask("慢", { stream: true, user: "s" }))).text();
    expect(s).toMatch(/data: \{"error":.*"timeout".*\}\n\ndata: \[DONE\]\n\n$/s);
    release();
    await b.done();
  });

  it("client disconnect aborts a visitor thread but leaves an owner-domain thread running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async (_ctx, signal) => (await Promise.race([gate, new Promise((r) => signal?.addEventListener("abort", r))]), "做完了"));
    const tok = b.clients.add("plat", "adapter", { threadPrefix: "plat-", trust: "visitor" });
    const ac1 = new AbortController();
    const vis = fetch(`${b.base}/v1/chat/completions`, { method: "POST", signal: ac1.signal, body: JSON.stringify(ask("访客的活", { user: "v2" })), headers: { authorization: `Bearer ${tok}` } }).catch(() => undefined);
    const ac2 = new AbortController();
    const own = fetch(`${b.base}/v1/chat/completions`, { method: "POST", signal: ac2.signal, body: JSON.stringify(ask("主人的活")), headers: { authorization: "Bearer owner-token" } }).catch(() => undefined);
    await until(() => b.calls() === 2);
    ac1.abort();
    ac2.abort();
    await Promise.all([vis, own]);
    await until(() => b.home.recentTurns().some((t) => t.key.thread === "plat-v2"));
    expect(b.home.recentTurns().find((t) => t.key.thread === "plat-v2")!.stop).toBe("aborted");
    release();
    await until(() => b.home.recentTurns().some((t) => t.key.thread === "openai-default"));
    expect(b.home.recentTurns().find((t) => t.key.thread === "openai-default")!).toMatchObject({ stop: "done", text: "做完了" });
    await b.done();
  });
});
