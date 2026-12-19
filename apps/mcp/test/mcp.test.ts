import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { LlmClient } from "@retinuum/core";
import { connectGateway, openClients, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { createMcpBridge } from "../src/bridge.ts";

const root = resolve(import.meta.dirname, "../../..");
const llmOf = (brain: (ctx: Context, signal?: AbortSignal) => string | AssistantMessage | Promise<string | AssistantMessage>): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx, { signal }) {
    const r = await brain(ctx, signal);
    return typeof r === "string" ? fauxAssistantMessage(r) : r;
  },
});
const lastText = (ctx: Context) => JSON.stringify(ctx.messages.at(-1)?.content ?? "");
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

async function boot(brain: Parameters<typeof llmOf>[0], debounceMs = 0) {
  const data = await mkdtemp(join(tmpdir(), "rt-mcp-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs } });
  const clients = openClients(data, "owner-token");
  const gw = await serveGateway(home, { token: "owner-token", clients });
  const token = clients.add("claude", "adapter", { threadPrefix: "mcp-claude-", trust: "owner" });
  return { home, url: `ws://127.0.0.1:${gw.port}`, token, done: async () => (await gw.close(), await home.stop()) };
}

/** 桥在本进程里跑，MCP 客户端走内存传输（等待时间可以调短）。 */
async function inProcess(b: Awaited<ReturnType<typeof boot>>, waitMs: number, ticketMs?: number) {
  const gw = await connectGateway(b.url, b.token);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await createMcpBridge(gw, { waitMs, ...(ticketMs ? { ticketMs } : {}) })().connect(st as never);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(ct);
  return { client, stop: async () => (await client.close(), await gw.stop()) };
}

describe("MCP bridge", () => {
  it("as a stdio child: ask returns the persona's answer; the thread is under the token's prefix, owner trust, source event", async () => {
    const b = await boot((ctx) => (lastText(ctx).includes("车牌") ? "沪A12345" : "？"));
    const transport = new StdioClientTransport({
      command: join(root, "node_modules/.bin/tsx"),
      args: [join(root, "apps/mcp/src/main.ts"), "--gateway", b.url],
      env: { PATH: process.env.PATH ?? "", RETINUUM_TOKEN: b.token },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport); // stdout 上有一行不是协议数据，这里就会出错
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["ask", "personas", "wait"]);
    expect(textOf(await client.callTool({ name: "personas", arguments: {} }))).toBe("main");
    expect(textOf(await client.callTool({ name: "ask", arguments: { text: "我的车牌是多少" } }))).toBe("沪A12345");
    const t = b.home.recentTurns().find((x) => x.key.thread === "mcp-claude-main")!;
    expect(t.key.trust).toEqual(b.home.ownerDm("main").trust);
    expect(t.sources).toEqual(["event"]);
    expect(t.msgIds[0]).toMatch(/^claude:/);
    await client.close();
    await b.done();
  }, 30_000);

  it("asks are serialized: two at once become two turns, each gets its own answer", async () => {
    const b = await boot(async (ctx) => {
      await new Promise((r) => setTimeout(r, 100));
      return lastText(ctx).includes("一") ? "答一" : "答二";
    }, 300); // 收件箱 300 毫秒合并窗口：不排队的话两条会合成一轮
    const { client, stop } = await inProcess(b, 10_000);
    const [r1, r2] = await Promise.all([client.callTool({ name: "ask", arguments: { text: "问题一" } }), client.callTool({ name: "ask", arguments: { text: "问题二" } })]);
    expect([textOf(r1), textOf(r2)]).toEqual(["答一", "答二"]);
    const turns = b.home.recentTurns().filter((x) => x.key.thread === "mcp-claude-main");
    expect(turns.map((x) => x.msgIds.length)).toEqual([1, 1]);
    await stop();
    await b.done();
  }, 20_000);

  it("a cancelled ask stops its turn and doesn't hold the queue", async () => {
    let started = false;
    const b = await boot(async (ctx, signal) => {
      if (lastText(ctx).includes("二")) return "答二";
      started = true;
      await new Promise((r) => signal?.addEventListener("abort", r));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    });
    const { client, stop } = await inProcess(b, 10_000);
    const ac = new AbortController();
    const first = client.callTool({ name: "ask", arguments: { text: "问题一" } }, { signal: ac.signal }).catch(() => "cancelled");
    const end = Date.now() + 5000;
    while (!started && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    expect(await first).toBe("cancelled");
    const t0 = Date.now();
    expect(textOf(await client.callTool({ name: "ask", arguments: { text: "问题二" } }))).toBe("答二");
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(b.home.recentTurns().find((t) => t.key.thread === "mcp-claude-main")!.stop).toBe("aborted");
    await stop();
    await b.done();
  }, 30_000);

  it("a ticket nobody comes back for expires", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "晚了"));
    const { client, stop } = await inProcess(b, 50, 200);
    const ticket = /"ticket":"([^"]+)"/.exec(textOf(await client.callTool({ name: "ask", arguments: { text: "慢活" } })))![1]!;
    await new Promise((r) => setTimeout(r, 300));
    const r = await client.callTool({ name: "wait", arguments: { ticket } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("没有这个 ticket");
    release();
    await stop();
    await b.done();
  }, 20_000);

  it("a long turn returns a ticket; wait gets the answer; a pending approval is mentioned (the caller can't approve)", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "跑完了" : fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }, { id: "c1" }), { stopReason: "toolUse" })));
    const { client, stop } = await inProcess(b, 500);
    const first = textOf(await client.callTool({ name: "ask", arguments: { text: "跑个命令" } }));
    expect(first).toContain("在等主人在他的渠道里批 #");
    const ticket = /"ticket":"([^"]+)"/.exec(first)![1]!;
    expect(textOf(await client.callTool({ name: "wait", arguments: { ticket } }))).toContain("还没做完");
    const p = b.home.pending()[0]!;
    expect(p.key.thread).toBe("mcp-claude-main");
    await b.home.answerAsync(p.key, p.seq, "once");
    const final = textOf(await client.callTool({ name: "wait", arguments: { ticket } }));
    expect(final).toContain("跑完了");
    expect(final).toContain(`#${p.n}`);
    expect((await client.callTool({ name: "wait", arguments: { ticket } })).isError).toBe(true);
    await stop();
    await b.done();
  }, 20_000);
});
