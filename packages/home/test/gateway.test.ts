import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import type { LlmClient } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { connectGateway, serveGateway, startHome, type HomeEvent } from "../src/index.ts";

const fetchTool: ToolDefinition = {
  tool: { name: "fetch", description: "f", parameters: obj({}) },
  idempotent: true,
  external: true,
  async execute() {
    return { content: [{ type: "text", text: "网页内容" }] };
  },
};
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

async function boot(brain: (ctx: Context) => string | AssistantMessage) {
  const data = await mkdtemp(join(tmpdir(), "rt-gw-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => [...b.filter((t) => !t.tool.name.startsWith("web_")), fetchTool], inbox: { debounceMs: 0 } });
  const gw = await serveGateway(home, { token: "secret-token" });
  const url = `ws://127.0.0.1:${gw.port}`;
  return { home, gw, url, data, done: async () => (await gw.close(), await home.stop()) };
}

describe("gateway", () => {
  it("refuses a client with the wrong token", async () => {
    const b = await boot(() => "好");
    await expect(connectGateway(b.url, "wrong")).rejects.toThrow(/4003/);
    await b.done();
  });

  it("a remote client talks to the home like a local one: send, events, personas", async () => {
    const b = await boot(() => "你好，主人");
    const remote = await connectGateway(b.url, "secret-token");
    const seen: HomeEvent[] = [];
    remote.subscribe((e) => seen.push(e));
    expect(remote.ownerDm("main").trust).toEqual({ kind: "owner", id: "leo" });
    await remote.send(remote.ownerDm("main"), "在吗");
    await until(() => seen.some((e) => e.type === "event" && e.event.type === "turn/end"));
    expect(seen.some((e) => e.type === "event" && e.event.type === "llm/response" && JSON.stringify(e.event.message).includes("你好，主人"))).toBe(true);
    await remote.newPersona("travel", "查机票");
    expect(remote.personas().map((p) => p.id)).toContain("travel");
    await expect(remote.send(remote.ownerDm("nobody"), "x")).rejects.toThrow(/没有分身 nobody/);
    await remote.stop();
    await b.done();
  });

  it("a client that connects later sees the approval that is waiting, and can answer it", async () => {
    let step = 0;
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("fetch", {});
      return ++step === 1 ? call("write", { path: join(b.data, "x.txt"), content: "x" }) : "写好了";
    });
    await b.home.send(b.home.ownerDm("main"), "抓网页然后写文件");
    await until(() => b.home.pending().length === 1);
    const late = await connectGateway(b.url, "secret-token");
    expect(late.pending().map((a) => a.name)).toEqual(["write"]);
    const a = late.pending()[0]!;
    late.answer(a.key, a.seq, "once");
    await until(() => existsSync(join(b.data, "x.txt")));
    await until(() => late.pending().length === 0);
    await late.stop();
    await b.done();
  });

  it("answering over the gateway reports the gateway's real outcome: a card already answered elsewhere is not '允许'", async () => {
    let step = 0;
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("fetch", {});
      return ++step === 1 ? call("write", { path: join(b.data, "x.txt"), content: "x" }) : "写好了";
    });
    const c = await connectGateway(b.url, "secret-token");
    await b.home.send(b.home.ownerDm("main"), "抓网页然后写文件");
    await until(() => c.pending().length === 1);
    const a = c.pending()[0]!;
    expect(b.home.answer(a.key, a.seq, "deny")).toBe(true); // 终端先拒了，客户端还没听到
    expect(await c.answerAsync(a.key, a.seq, "once")).toEqual({ ok: false, was: "deny" });
    expect(await b.home.answerAsync(a.key, a.seq, "once")).toEqual({ ok: false, was: "deny" });
    await c.stop();
    await b.gw.close();
    await expect(c.answerAsync(a.key, a.seq, "once")).rejects.toThrow("断了");
    await b.home.stop();
  });

  it("rejects malformed requests without dropping the connection", async () => {
    const b = await boot(() => "好");
    const ws = new WebSocket(b.url);
    const got: any[] = [];
    ws.addEventListener("message", (m) => got.push(JSON.parse(String(m.data))));
    await new Promise((r) => ws.addEventListener("open", r));
    ws.send(JSON.stringify({ type: "hello", token: "secret-token" }));
    await until(() => got.some((m) => m.type === "ready"));
    ws.send(JSON.stringify({ id: 1, type: "send", key: { persona: "main" }, text: "x" }));
    await until(() => got.some((m) => m.type === "reply" && m.id === 1));
    expect(got.find((m) => m.id === 1)).toMatchObject({ ok: false });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
    await b.done();
  });

  it("junk before hello (null, non-ASCII token of the right length) only drops that connection, the gateway keeps serving", async () => {
    const b = await boot(() => "好");
    for (const frame of ["null", "42", JSON.stringify({ type: "hello", token: "é".repeat("secret-token".length) })]) {
      const ws = new WebSocket(b.url);
      await new Promise((r) => ws.addEventListener("open", r));
      const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
      ws.send(frame);
      expect(await closed).toBeGreaterThanOrEqual(4000);
    }
    const c = await connectGateway(b.url, "secret-token");
    await c.stop();
    await b.done();
  });

  it("a client whose gateway went away fails calls at once instead of waiting forever", async () => {
    const b = await boot(() => "好");
    const c = await connectGateway(b.url, "secret-token");
    await b.gw.close();
    await until(() => true, 50);
    await new Promise((r) => setTimeout(r, 100));
    await expect(c.send(c.ownerDm("main"), "在吗")).rejects.toThrow("断了");
    await b.home.stop();
  });

  it("a channel must use the gateway's data dir: no token file → clear error; other dir → refused", async () => {
    const { connectChannel } = await import("../src/gateway.ts");
    const b = await boot(() => "好");
    const other = await mkdtemp(join(tmpdir(), "rt-other-"));
    await expect(connectChannel(b.url, other)).rejects.toThrow("gateway.token 不存在");
    expect(existsSync(join(other, "gateway.token"))).toBe(false);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(other, "gateway.token"), "secret-token");
    await expect(connectChannel(b.url, other)).rejects.toThrow("不一样");
    writeFileSync(join(b.data, "gateway.token"), "secret-token");
    const ok = await connectChannel(b.url, b.data);
    await ok.stop();
    await b.done();
  });
});
