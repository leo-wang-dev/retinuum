import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import type { LlmClient, ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { startHome, type HomeEvent } from "../src/index.ts";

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
  const data = await mkdtemp(join(tmpdir(), "rt-home-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => [...b.filter((t) => t.tool.name !== "web_search" && t.tool.name !== "web_fetch"), fetchTool], inbox: { debounceMs: 0 } });
  const seen: HomeEvent[] = [];
  home.subscribe((e) => seen.push(e));
  return { home, data, seen };
}

describe("home", () => {
  it("a message to the owner chat runs a turn and streams its events", async () => {
    const { home, seen } = await boot(() => "你好，主人");
    await home.send(home.ownerDm("main"), "在吗");
    await until(() => seen.some((e) => e.type === "event" && e.event.type === "turn/end"));
    expect(seen.some((e) => e.type === "event" && e.event.type === "llm/response" && JSON.stringify(e.event.message).includes("你好，主人"))).toBe(true);
    expect(seen.every((e) => e.type !== "event" || e.key.persona === "main")).toBe(true);
    await home.stop();
  });

  it("keeps the approvals that are waiting, so a client that connects later can show them; answering clears it", async () => {
    let step = 0;
    const { home, data, seen } = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("fetch", {});
      return ++step === 1 ? call("write", { path: join(data, "x.txt"), content: "x" }) : "写好了";
    });
    await home.send(home.ownerDm("main"), "抓网页然后写文件");
    await until(() => home.pending().length === 1);
    const a = home.pending()[0]!;
    expect(a.name).toBe("write");
    expect(home.answer(a.key, a.seq, "once")).toBe(true);
    await until(() => seen.some((e) => e.type === "event" && e.event.type === "turn/end"));
    expect(home.pending()).toEqual([]);
    expect(existsSync(join(data, "x.txt"))).toBe(true);
    await home.stop();
  });

  it("a group thread gets its own log, next to the persona's owner chat", async () => {
    const { home, data, seen } = await boot(() => "收到");
    const group: ThreadKey = { persona: "main", thread: "family", trust: { kind: "group", id: "family" } };
    await home.send(group, "大家好", { source: "event", external: true }); // 渠道的来源类型到接渠道时再定
    await until(() => seen.some((e) => e.type === "event" && e.key.thread === "family" && e.event.type === "turn/end"));
    expect(existsSync(join(data, "threads", "main", "family.jsonl"))).toBe(true);
    await home.stop();
  });

  it("refuses a persona that does not exist, and opens one that was just created", async () => {
    const { home } = await boot(() => "好");
    await expect(home.send(home.ownerDm("nobody"), "x")).rejects.toThrow(/没有分身 nobody/);
    await home.newPersona("travel", "查机票");
    expect(home.personas().map((p) => p.id)).toContain("travel");
    await home.stop();
  });

  it("the startup spending scan skips thread logs it can't stat or read (dangling link, a dir, a pipe) instead of failing to start", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-home-"));
    const { mkdir, symlink } = await import("node:fs/promises");
    await mkdir(join(data, "threads", "main", "d.jsonl"), { recursive: true });
    await symlink(join(data, "nowhere"), join(data, "threads", "main", "gone.jsonl"));
    if (process.platform !== "win32") (await import("node:child_process")).execFileSync("mkfifo", [join(data, "threads", "main", "p.jsonl")]);
    const home = await startHome({ data, llm: llmOf(() => "好"), ownerId: "leo", inbox: { debounceMs: 0 } });
    await home.stop();
  });

  it("today's spending of threads not reopened after a restart still counts toward the daily budget", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-home-"));
    // 重启前一个群线花了 $6（今天），重启后没人再开它
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(data, "threads", "main"), { recursive: true });
    const key = { persona: "main", thread: "feishu-g-oc_1", trust: { kind: "group", id: "feishu:oc_1" } };
    const charged = { type: "budget/charged", usd: 6, inputTokens: 1, outputTokens: 1, model: "m", ...key, seq: 1, ts: new Date().toISOString() };
    const old = { ...charged, usd: 100, seq: 2, ts: new Date(Date.now() - 3 * 86_400_000).toISOString() }; // 前几天的不算
    await writeFile(join(data, "threads", "main", "feishu-g-oc_1.jsonl"), JSON.stringify(old) + "\n" + JSON.stringify(charged) + "\n");
    const over = await startHome({ data, llm: llmOf(() => "好"), ownerId: "leo", dailyUsd: 5, inbox: { debounceMs: 0 } });
    const seen: HomeEvent[] = [];
    over.subscribe((e) => seen.push(e));
    await over.send(over.ownerDm("main"), "在吗");
    await until(() => seen.some((e) => e.type === "turn-done"));
    expect(seen.find((e) => e.type === "turn-done")).toMatchObject({ turn: { stop: "budget" } });
    await over.stop();
    const under = await startHome({ data, llm: llmOf(() => "好"), ownerId: "leo", dailyUsd: 7, inbox: { debounceMs: 0 } });
    const seen2: HomeEvent[] = [];
    under.subscribe((e) => seen2.push(e));
    await under.send(under.ownerDm("main"), "在吗");
    await until(() => seen2.some((e) => e.type === "turn-done"));
    expect(seen2.find((e) => e.type === "turn-done")).toMatchObject({ turn: { stop: "done" } });
    await under.send(key as ThreadKey, "群里又有人说话", { source: "channel", external: true }); // 再打开这条线：它的花费不算两遍
    await until(() => seen2.filter((e) => e.type === "turn-done").length === 2);
    expect(seen2.filter((e) => e.type === "turn-done")[1]).toMatchObject({ turn: { stop: "done" } });
    await under.stop();
  });

  it("a scheduled result for the owner is kept for redelivery even after 200 busier turns elsewhere", async () => {
    const { home, seen } = await boot(() => "好");
    await home.send(home.ownerDm("main"), "提醒喝水", { source: "schedule", msgId: "job:1" });
    await until(() => seen.filter((e) => e.type === "turn-done").length === 1);
    const pushed = home.recentTurns()[0]!.id;
    const group: ThreadKey = { persona: "main", thread: "busy", trust: { kind: "group", id: "busy" } };
    for (let i = 0; i < 201; i++) {
      await home.send(group, `第 ${i} 条`, { source: "channel", external: true, msgId: `x:busy:${i}` });
      await until(() => seen.filter((e) => e.type === "turn-done").length === i + 2);
    }
    expect(home.recentTurns().map((t) => t.id)).toContain(pushed);
    expect(home.recentTurns().filter((t) => t.key.thread === "busy")).toHaveLength(200);
    await home.stop();
  }, 60_000);
});

describe("threadFacts", () => {
  it("says what kind of chat it is for group and visitor threads, nothing for the owner's", async () => {
    const { threadFacts } = await import("../src/index.ts");
    expect(threadFacts({ persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } })).toBe("");
    expect(threadFacts({ persona: "main", thread: "feishu-oc_1", trust: { kind: "group", id: "oc_1" } })).toContain("不是主人");
    expect(threadFacts({ persona: "main", thread: "feishu-dm-ou_1", trust: { kind: "visitor", id: "ou_1" } })).toContain("访客");
  });
});

describe("lockData", () => {
  it("a second home on the same data dir is refused; a lock left by a dead process is taken over", async () => {
    const { lockData } = await import("../src/index.ts");
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const d = await mkdtemp(join(tmpdir(), "rt-lock-"));
    const release = lockData(d);
    expect(() => lockData(d)).toThrow("已经有一个在跑");
    release();
    lockData(d)();
    await writeFile(join(d, "home.lock"), "999999"); // 不存在的进程
    lockData(d)();
    await writeFile(join(d, "home.lock"), ""); // 写到一半掉电留下的空锁
    lockData(d)();
    await writeFile(join(d, "home.lock"), String(process.pid)); // 容器重启后进程号一样，但不是这个进程拿的
    expect(() => lockData(d)).not.toThrow();
  });
});

describe("state files cut short by a crash", () => {
  it("an empty approvals.json / recent-turns.json does not stop the home from starting; the bad copy is kept", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const { startHome } = await import("../src/index.ts");
    const data = await mkdtemp(join(tmpdir(), "rt-trunc-"));
    await writeFile(join(data, "approvals.json"), "");
    await writeFile(join(data, "recent-turns.json"), "[{\"id\":");
    const home = await startHome({ data, ownerId: "leo", llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("好") } });
    expect(home.recentTurns()).toEqual([]);
    expect(existsSync(join(data, "approvals.json.bad"))).toBe(true);
    await home.stop();
  });
});
