import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type Context } from "@earendil-works/pi-ai";
import { openClients, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { a2aRoute } from "../src/index.ts";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

async function boot(brain: (ctx: Context, signal?: AbortSignal) => string | Promise<string> = () => "收到", waitMs?: number) {
  const data = await mkdtemp(join(tmpdir(), "rt-a2a-"));
  let calls = 0;
  const home = await startHome({
    data,
    ownerId: "leo",
    inbox: { debounceMs: 0 },
    tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")),
    llm: {
      modelId: "f",
      contextWindow: 1e5,
      maxOutput: 1000,
      call: async (ctx, { signal }) => {
        calls++;
        const text = await brain(ctx, signal);
        return signal?.aborted ? fauxAssistantMessage("", { stopReason: "aborted" }) : fauxAssistantMessage(text);
      },
    },
  });
  await home.newPersona("helper", "秘密人设：只说暗号 7f3a");
  const clients = openClients(data, "owner-token");
  const gw = await serveGateway(home, { token: "owner-token", clients, routes: [a2aRoute(waitMs ? { waitMs } : {})] });
  const base = `http://127.0.0.1:${gw.port}`;
  let n = 0;
  const rpc = async (token: string, method: string, params: unknown) => {
    const r = await fetch(`${base}/a2a`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }), headers: { authorization: `Bearer ${token}` } });
    return { status: r.status, ...(await r.json()) } as { status: number; result?: any; error?: { code: number; message: string } };
  };
  const msg = (messageId: string, text: string, contextId?: string) => ({ message: { role: "user", messageId, ...(contextId ? { contextId } : {}), parts: [{ kind: "text", text }] } });
  return { home, clients, base, rpc, msg, calls: () => calls, done: async () => (await gw.close(), await home.stop()) };
}

describe("a2a inbound", () => {
  it("agent card: no auth, one skill per persona, no instructions or secrets, url from Host", async () => {
    const b = await boot();
    const r = await fetch(`${b.base}/.well-known/agent-card.json`);
    expect(r.status).toBe(200);
    const card = await r.json();
    expect(card).toMatchObject({ name: "Retinuum", url: `${b.base}/a2a`, capabilities: { streaming: false, pushNotifications: false }, securitySchemes: { bearer: { type: "http", scheme: "bearer" } } });
    expect(card.skills.map((s: { id: string }) => s.id).sort()).toEqual(["helper", "main"]);
    const raw = JSON.stringify(card);
    expect(raw).not.toContain("7f3a");
    expect(raw).not.toContain("owner-token");
    expect(raw).not.toMatch(/bash|send_file|tools/);
    await b.done();
  });

  it("message/send as a visitor peer: thread under its prefix, visitor trust, completed task; resend of the same messageId runs once", async () => {
    const b = await boot(() => "你好对端");
    const peer = b.clients.add("peerA", "adapter", { threadPrefix: "peerA-", trust: "visitor" });
    const r = await b.rpc(peer, "message/send", b.msg("m-1", "你好", "ctx1"));
    expect(r.result).toMatchObject({ id: "m-1", contextId: "ctx1", kind: "task", status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: "你好对端" }] } } });
    const t = b.home.recentTurns()[0]!;
    expect(t.key.thread).toBe("peerA-ctx1");
    expect(t.key.trust).toEqual({ kind: "visitor", id: "peerA:ctx1" });
    expect(t.sources).toEqual(["channel"]);
    expect((await b.rpc(peer, "message/send", b.msg("m-1", "你好", "ctx1"))).result.status.state).toBe("completed");
    expect(b.calls()).toBe(1);
    // v1.0 写法：SendMessage → {task}，状态和角色用大写枚举，片段不带 kind；persona 从 metadata 选
    const v1 = await b.rpc(peer, "SendMessage", { message: { role: "ROLE_USER", messageId: "m-2", parts: [{ text: "hi" }] }, metadata: { persona: "helper" } });
    expect(v1.result.task).toMatchObject({ id: "m-2", contextId: "default", status: { state: "TASK_STATE_COMPLETED", message: { role: "ROLE_AGENT", parts: [{ text: "你好对端" }] } } });
    expect(b.home.recentTurns().find((x) => x.msgIds.includes("peerA:a2a:m-2"))!.key).toMatchObject({ persona: "helper", thread: "peerA-default" });
    await b.done();
  });

  it("owner token → owner domain thread a2a-<contextId>", async () => {
    const b = await boot();
    await b.rpc("owner-token", "message/send", b.msg("o-1", "hi", "c"));
    const t = b.home.recentTurns()[0]!;
    expect(t.key.thread).toBe("a2a-c");
    expect(t.key.trust).toEqual(b.home.ownerDm("main").trust);
    await b.done();
  });

  it("not done in time → working; tasks/get later → completed; another peer can't see or cancel it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "慢慢做完了"), 100);
    const a = b.clients.add("peerA", "adapter", { threadPrefix: "peerA-", trust: "visitor" });
    const other = b.clients.add("peerB", "adapter", { threadPrefix: "peerB-", trust: "visitor" });
    expect((await b.rpc(a, "message/send", b.msg("t-1", "慢活"))).result.status.state).toBe("working");
    expect((await b.rpc(a, "tasks/get", { id: "t-1" })).result.status.state).toBe("working");
    expect((await b.rpc(other, "tasks/get", { id: "t-1" })).error?.code).toBe(-32001);
    expect((await b.rpc(other, "tasks/cancel", { id: "t-1" })).error?.code).toBe(-32001);
    release();
    await until(() => b.home.recentTurns().length === 1);
    expect((await b.rpc(a, "tasks/get", { id: "t-1" })).result).toMatchObject({ id: "t-1", contextId: "default", status: { state: "completed", message: { parts: [{ text: "慢慢做完了" }] } } });
    expect((await b.rpc(other, "GetTask", { id: "t-1" })).error?.code).toBe(-32001);
    expect((await b.rpc(a, "tasks/cancel", { id: "t-1" })).error?.code).toBe(-32002);
    await b.done();
  });

  it("open tasks are capped per peer: one peer's flood doesn't evict another's; the same messageId on another contextId doesn't run twice", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "好了"), 1);
    const a = b.clients.add("peerA", "adapter", { threadPrefix: "peerA-", trust: "visitor" });
    const flood = b.clients.add("peerB", "adapter", { threadPrefix: "peerB-", trust: "visitor" });
    expect((await b.rpc(a, "message/send", b.msg("a-1", "A 的活", "c1"))).result.status.state).toBe("working");
    expect((await b.rpc(a, "message/send", b.msg("a-1", "A 的活", "c2"))).error?.code).toBe(-32602);
    for (let i = 0; i < 1001; i += 50) await Promise.all(Array.from({ length: Math.min(50, 1001 - i) }, (_, j) => b.rpc(flood, "message/send", b.msg(`f-${i + j}`, "刷"))));
    expect((await b.rpc(a, "tasks/get", { id: "a-1" })).result).toMatchObject({ contextId: "c1", status: { state: "working" } });
    expect((await b.rpc(flood, "tasks/get", { id: "f-0" })).error?.code).toBe(-32001); // 挤掉的是它自己最早的
    release();
    await until(() => b.home.recentTurns().some((t) => t.msgIds.includes("peerA:a2a:a-1")));
    expect(b.home.recentTurns().filter((t) => t.key.thread.startsWith("peerA-")).map((t) => t.key.thread)).toEqual(["peerA-c1"]);
    await b.done();
  }, 60_000);

  it("a peer revoked while message/send waits gets 401, not the answer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "机密回答"));
    const a = b.clients.add("peerA", "adapter", { threadPrefix: "peerA-", trust: "visitor" });
    const r = b.rpc(a, "message/send", b.msg("r-1", "问"));
    await until(() => b.calls() === 1);
    b.clients.revoke("peerA");
    release();
    const res = await r;
    expect(res.status).toBe(401);
    expect(JSON.stringify(res)).not.toContain("机密回答");
    await b.done();
  });

  it("tasks/cancel stops the running turn", async () => {
    const b = await boot(async (_c, signal) => (await new Promise((r) => signal?.addEventListener("abort", r)), "不该出现"), 100);
    const a = b.clients.add("peerA", "adapter", { threadPrefix: "peerA-", trust: "visitor" });
    expect((await b.rpc(a, "message/send", b.msg("c-1", "长活"))).result.status.state).toBe("working");
    await until(() => b.calls() === 1); // 这一轮开始跑了（还排着的停不到）
    const r = await b.rpc(a, "CancelTask", { id: "c-1" });
    expect(r.result.status.state).toBe("TASK_STATE_CANCELED");
    expect(b.home.recentTurns()[0]!.stop).toBe("aborted");
    await b.done();
  });

  it("inherited names aren't methods (toString, __proto__ → -32601); a notification (no id) gets 204 and nothing runs", async () => {
    const b = await boot();
    for (const m of ["toString", "__proto__", "constructor", "hasOwnProperty"]) expect((await b.rpc("owner-token", m, { id: "x" })).error?.code, m).toBe(-32601);
    const r = await fetch(`${b.base}/a2a`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "message/send", params: b.msg("n-1", "hi") }), headers: { authorization: "Bearer owner-token" } });
    expect(r.status).toBe(204);
    expect(await r.text()).toBe("");
    await new Promise((r) => setTimeout(r, 100));
    expect(b.calls()).toBe(0);
    await b.done();
  });

  it("JSON-RPC errors: parse -32700, unknown method -32601, bad params -32602, no token 401, node 403", async () => {
    const b = await boot();
    const post = (body: string, token = "owner-token") => fetch(`${b.base}/a2a`, { method: "POST", body, headers: { authorization: `Bearer ${token}` } });
    expect((await (await post("{oops")).json()).error.code).toBe(-32700);
    expect((await b.rpc("owner-token", "tasks/resubscribe", {})).error?.code).toBe(-32601);
    expect((await b.rpc("owner-token", "message/send", { message: { messageId: "x" } })).error?.code).toBe(-32602);
    expect((await b.rpc("owner-token", "message/send", b.msg("x", "hi", "../owner-dm"))).error?.code).toBe(-32602);
    expect((await b.rpc("owner-token", "message/send", { message: { messageId: "x", parts: [{ kind: "file", file: { uri: "file:///etc/passwd" } }] } })).error?.code).toBe(-32602);
    expect((await b.rpc("owner-token", "message/send", { ...b.msg("x", "hi"), metadata: { persona: "nobody" } })).error?.code).toBe(-32602);
    expect((await post("{}", "nope")).status).toBe(401);
    expect((await post("{}", b.clients.add("phone", "node"))).status).toBe(403);
    expect(b.calls()).toBe(0);
    await b.done();
  });
});
