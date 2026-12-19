import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type ClientContext, type SessionUpdate } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { openClients, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
type Brain = (ctx: Context, signal?: AbortSignal) => string | AssistantMessage | Promise<string | AssistantMessage>;
const llmOf = (brain: Brain): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx, { signal }) {
    const r = await brain(ctx, signal);
    return typeof r === "string" ? fauxAssistantMessage(r) : r;
  },
});
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

async function boot(brain: Brain, debounceMs = 0) {
  const data = await mkdtemp(join(tmpdir(), "rt-acp-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs } });
  const clients = openClients(data, "owner-token");
  const gw = await serveGateway(home, { token: "owner-token", clients });
  const token = clients.add("zed", "adapter", { threadPrefix: "acp-zed-", trust: "owner" });
  return { home, gw, url: `ws://127.0.0.1:${gw.port}`, token, data };
}

/** 像编辑器一样拉起桥（stdio ndjson），跑 op。 */
async function editor<T>(b: Awaited<ReturnType<typeof boot>>, op: (ctx: ClientContext, updates: SessionUpdate[]) => Promise<T>) {
  const child = spawn(join(root, "node_modules/.bin/tsx"), [join(root, "apps/acp/src/main.ts"), "--gateway", b.url], {
    env: { PATH: process.env.PATH ?? "", RETINUUM_TOKEN: b.token },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const updates: SessionUpdate[] = [];
  const stream = ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
  try {
    return await client({ name: "test" })
      .onNotification(methods.client.session.update, ({ params }) => void updates.push(params.update))
      .connectWith(stream, async (ctx) => {
        const init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        expect(init.agentCapabilities?.promptCapabilities).toMatchObject({ image: false, audio: false });
        expect(init.agentCapabilities?.loadSession).toBe(false);
        return op(ctx, updates);
      });
  } finally {
    child.kill();
  }
}
const chunks = (u: SessionUpdate[]) => u.flatMap((x) => (x.sessionUpdate === "agent_message_chunk" && x.content.type === "text" ? [x.content.text] : [])).join("");

describe("ACP bridge", () => {
  it("session/new → a thread under the prefix; prompt streams tool calls and text, ends with end_turn", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "看完了" : fauxAssistantMessage(fauxToolCall("read", { path: "nope.txt" }, { id: "r1" }), { stopReason: "toolUse" })));
    await editor(b, async (ctx, updates) => {
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] });
      expect(sessionId).toMatch(/^acp-zed-[0-9a-f]{8}$/);
      const r = await ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "看下" }, { type: "text", text: "那个文件" }] });
      expect(r.stopReason).toBe("end_turn");
      expect(updates.find((u) => u.sessionUpdate === "tool_call")).toMatchObject({ toolCallId: "r1", title: "read", status: "in_progress" });
      expect(updates.find((u) => u.sessionUpdate === "tool_call_update")).toMatchObject({ toolCallId: "r1" });
      expect(chunks(updates)).toBe("看完了");
      const t = b.home.recentTurns().find((x) => x.key.thread === sessionId)!;
      expect(t.key.trust).toEqual(b.home.ownerDm("main").trust);
      expect(t.sources).toEqual(["event"]);
      await expect(ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "image", data: "", mimeType: "image/png" }] })).rejects.toThrow("只收文字");
    });
    await b.gw.close();
    await b.home.stop();
  }, 30_000);

  it("session/cancel aborts the running turn → stopReason cancelled", async () => {
    let started = false;
    const b = await boot(async (_ctx, signal) => {
      started = true;
      await new Promise((r) => signal?.addEventListener("abort", r));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    });
    await editor(b, async (ctx) => {
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] });
      const p = ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "慢慢想" }] });
      await until(() => started);
      await ctx.notify(methods.agent.session.cancel, { sessionId });
      expect((await p).stopReason).toBe("cancelled");
      await until(() => b.home.recentTurns().some((t) => t.key.thread === sessionId && t.stop === "aborted"));
    });
    await b.gw.close();
    await b.home.stop();
  }, 30_000);

  it("a prompt cancelled before its turn started doesn't hold up or leak into the next prompt", async () => {
    const b = await boot(async (ctx, signal) => {
      if (JSON.stringify(ctx.messages.at(-1)?.content).includes("第二条")) return "第二条的回答";
      await new Promise((r) => signal?.addEventListener("abort", r));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    }, 300); // 300 毫秒合并窗口：叫停时这一条还没开始
    await editor(b, async (ctx, updates) => {
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] });
      const p1 = ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "第一条" }] });
      await ctx.notify(methods.agent.session.cancel, { sessionId });
      expect((await p1).stopReason).toBe("cancelled");
      const p2 = ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "第二条" }] });
      const r2 = await Promise.race([p2, new Promise<undefined>((r) => setTimeout(r, 8000))]);
      expect(r2?.stopReason).toBe("end_turn");
      expect(chunks(updates)).toBe("第二条的回答");
      const turns = b.home.recentTurns().filter((t) => t.key.thread === sessionId);
      expect(turns.map((t) => [t.msgIds.length, t.stop])).toEqual([[1, "aborted"], [1, "done"]]);
    });
    await b.gw.close();
    await b.home.stop();
  }, 30_000);

  it("an approval on its thread shows as a 'waiting for the owner' chunk; the owner answers in their channel", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "没让跑" : fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }, { id: "c1" }), { stopReason: "toolUse" })));
    await editor(b, async (ctx, updates) => {
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] });
      const p = ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "跑个命令" }] });
      await until(() => chunks(updates).includes("在等主人在他的渠道里批 #"));
      const a = b.home.pending()[0]!;
      await b.home.answerAsync(a.key, a.seq, "deny");
      expect((await p).stopReason).toBe("end_turn");
      expect(chunks(updates)).toContain(`#${a.n}`);
      expect(chunks(updates)).toContain("没让跑");
    });
    await b.gw.close();
    await b.home.stop();
  }, 30_000);

  it("exits when stdin closes (0) and when the gateway goes away (1)", async () => {
    const b = await boot(() => "好");
    const run = () => {
      const child = spawn(join(root, "node_modules/.bin/tsx"), [join(root, "apps/acp/src/main.ts"), "--gateway", b.url], { env: { PATH: process.env.PATH ?? "", RETINUUM_TOKEN: b.token }, stdio: ["pipe", "pipe", "pipe"] });
      let err = "";
      child.stderr!.on("data", (d) => (err += d));
      return { child, ready: () => err.includes("已连上"), exited: new Promise((r) => child.once("exit", r)) };
    };
    const a = run();
    await until(() => a.ready(), 15_000);
    a.child.stdin!.end();
    expect(await a.exited).toBe(0);
    const c = run();
    await until(() => c.ready(), 15_000);
    await b.gw.close();
    expect(await c.exited).toBe(1);
    await b.home.stop();
  }, 30_000);
});
