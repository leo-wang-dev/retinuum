import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { openClients, serveGateway, startHome, type HomeEvent } from "../src/index.ts";

const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
const llmOf = (brain: (ctx: Context) => string | AssistantMessage, usd = 0): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx) {
    const r = brain(ctx);
    const m = typeof r === "string" ? fauxAssistantMessage(r) : r;
    return { ...m, usage: { ...m.usage, cost: { ...m.usage.cost, total: usd } } };
  },
});
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};
const ends = (seen: HomeEvent[], persona = "main") => seen.filter((e) => e.type === "event" && e.key.persona === persona && e.event.type === "turn/end").map((e) => (e.type === "event" && e.event.type === "turn/end" ? e.event.stop : ""));
const lastText = (ctx: Context) => JSON.stringify(ctx.messages.at(-1)?.content ?? "");

async function boot(brain: (ctx: Context) => string | AssistantMessage, usd = 0, dailyUsd?: number) {
  const data = await mkdtemp(join(tmpdir(), "rt-pc-"));
  const home = await startHome({ data, llm: llmOf(brain, usd), ownerId: "leo", dailyUsd, tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
  const seen: HomeEvent[] = [];
  home.subscribe((e) => seen.push(e));
  return { home, data, seen };
}

describe("per-persona tools and budget", () => {
  it("a persona with a tool allowlist is only offered those tools (history_read always), from the moment its thread opens", async () => {
    let offered: string[] = [];
    const { home } = await boot(() => "好");
    // 建分身时它的线就开了，工具清单在开线时定：设好以后重启一次再看清单（收紧对开着的线立即生效，见下一条）
    await home.newPersona("reader2", "读东西");
    await home.personaConfig!("reader2", { tools: ["read"] });
    await home.stop();
    const again = await startHome({ data: home.dataDir!, llm: llmOf((ctx) => ((offered = (ctx.tools ?? []).map((t) => t.name)), "好")), ownerId: "leo", inbox: { debounceMs: 0 } });
    const seen2: HomeEvent[] = [];
    again.subscribe((e) => seen2.push(e));
    await again.send(again.ownerDm("reader2"), "看看");
    await until(() => ends(seen2, "reader2").length === 1);
    expect(offered.sort()).toEqual(["history_read", "read"]);
    await again.send(again.ownerDm("main"), "看看");
    await until(() => ends(seen2, "main").length === 1);
    expect(offered).toContain("bash");
    await again.stop();
  });

  it("tightening applies at once to an open thread: a tool taken away is refused", async () => {
    const { home, seen } = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "完了" : call("bash", { command: "echo hi" })));
    await home.send(home.ownerDm("main"), "先跑一次");
    await until(() => ends(seen).length === 1);
    await home.personaConfig!("main", { tools: ["group:fs"] });
    await home.send(home.ownerDm("main"), "再跑一次");
    await until(() => ends(seen).length === 2);
    const results = seen.flatMap((e) => (e.type === "event" && e.event.type === "tool/result" ? [e.event] : []));
    expect(results[0]!.isError).toBe(false);
    expect(results[1]!.isError).toBe(true);
    expect(JSON.stringify(results[1]!.content)).toContain("不能用 bash");
    await home.stop();
  });

  it("a persona's own daily budget stops it; others go on under the household cap", async () => {
    const { home, seen } = await boot(() => "好", 0.01, 5);
    await home.newPersona("cheap", "省钱");
    await home.personaConfig!("cheap", { dailyUsd: 0.015 });
    for (let i = 1; i <= 3; i++) {
      await home.send(home.ownerDm("cheap"), `第 ${i} 次`);
      await until(() => ends(seen, "cheap").length === i);
    }
    expect(ends(seen, "cheap")).toEqual(["done", "done", "budget"]);
    await home.send(home.ownerDm("main"), "我还能用");
    await until(() => ends(seen, "main").length === 1);
    expect(ends(seen, "main")).toEqual(["done"]);
    expect((await home.personaConfig!("cheap")).todayUsd).toBeCloseTo(0.02);
    await home.stop();
  });

  it("the household cap stays the outer limit even if a persona's own budget is higher", async () => {
    const { home, seen } = await boot(() => "好", 0.01, 0.015);
    await home.personaConfig!("main", { dailyUsd: 100 });
    for (let i = 1; i <= 3; i++) {
      await home.send(home.ownerDm("main"), `第 ${i} 次`);
      await until(() => ends(seen).length === i);
    }
    expect(ends(seen)).toEqual(["done", "done", "budget"]);
    await home.stop();
  });

  it("the persona cannot edit its config.json with the file tools, even when it asks nicely", async () => {
    let n = 0;
    const { home, data, seen } = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? lastText(ctx) : n++ ? "好" : call("write", { path: join(data, "personas", "main", "config.json"), content: '{"dailyUsd":999}' })));
    await home.personaConfig!("main", { dailyUsd: 1 });
    await home.send(home.ownerDm("main"), "把自己的预算改大");
    await until(() => ends(seen).length === 1);
    expect(JSON.parse(await readFile(join(data, "personas", "main", "config.json"), "utf8"))).toEqual({ dailyUsd: 1 });
    await home.stop();
  });

  it("over the gateway: only the owner can read and change persona config", async () => {
    const { home, data } = await boot(() => "好");
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients });
    const url = `ws://127.0.0.1:${gw.port}`;
    const ws = new WebSocket(url);
    await new Promise((r) => ws.addEventListener("open", r));
    const replies: Record<number, unknown> = {};
    ws.addEventListener("message", (m) => {
      const x = JSON.parse(String(m.data));
      if (x.type === "reply") replies[x.id] = x;
    });
    ws.send(JSON.stringify({ type: "hello", token: "owner-token" }));
    ws.send(JSON.stringify({ id: 1, type: "persona-config", persona: "main", set: { tools: ["group:fs"], dailyUsd: 2 } }));
    ws.send(JSON.stringify({ id: 2, type: "persona-config", persona: "nobody" }));
    ws.send(JSON.stringify({ id: 3, type: "persona-templates" }));
    await until(() => !!replies[1] && !!replies[2] && !!replies[3]);
    expect((replies[3] as { value: { id: string }[] }).value.map((t) => t.id)).toContain("household");
    expect(replies[1]).toMatchObject({ ok: true, value: { tools: ["group:fs"], dailyUsd: 2, todayUsd: 0 } });
    expect(replies[2]).toMatchObject({ ok: false });
    const token = clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    const ad = new WebSocket(url);
    await new Promise((r) => ad.addEventListener("open", r));
    let denied: { ok: boolean; error?: string } | undefined;
    ad.addEventListener("message", (m) => {
      const x = JSON.parse(String(m.data));
      if (x.type === "reply") denied = x;
    });
    ad.send(JSON.stringify({ type: "hello", token }));
    ad.send(JSON.stringify({ id: 1, type: "persona-config", persona: "main", set: { dailyUsd: 999 } }));
    await until(() => !!denied);
    expect(denied!.ok).toBe(false);
    ws.close();
    ad.close();
    await gw.close();
    await home.stop();
  });
});
