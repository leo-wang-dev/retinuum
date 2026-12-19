import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { isProactive, startHome, type TurnDone } from "../src/index.ts";

/**
 * 每日总结不是代码里的流程：主人（或控制台的「开启每日总结」按钮）发一句普通的话，分身自己用 routine 建定时任务；
 * 到点时它收到 [定时任务「…」]，自己翻今天的记录写总结，结果作为主动推送发给主人。这里用假模型把这条路走通。
 */
const ASK = "请每天晚上 9 点（按我的时区）给我发一份当天的总结：今天聊了什么、办了什么、还有什么没办完。用你的定时任务设好，设好后告诉我。";
const call = (name: string, args: Record<string, string | number>) => fauxAssistantMessage(fauxToolCall(name, args as Record<string, string>, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
const until = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};
const last = (ctx: Context) => {
  const m = ctx.messages.at(-1)!;
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
};

describe("daily summary is a routine the persona sets up itself", () => {
  it("owner asks → model calls routine (cron for the real thing) → the job fires → a proactive turn with the summary", async () => {
    const fireAt = () => new Date(Date.now() + 1500).toISOString();
    const brain = (ctx: Context): string | AssistantMessage => {
      const text = last(ctx);
      const results = ctx.messages.filter((m) => m.role === "toolResult").length;
      if (text.includes("[定时任务「每日总结」]")) return "今日总结：聊了 3 件事，办完 2 件，还剩 1 件。";
      // 真模型会用 cron；测试里再建一个马上到点的同名任务，看到点后的整条路
      if (text.includes("每天晚上 9 点")) return call("routine", { action: "add", name: "每日总结", prompt: "写今天的总结发给主人", cron: "0 21 * * *", tz: "Asia/Shanghai" });
      if (results === 1) return call("routine", { action: "add", name: "每日总结", prompt: "写今天的总结发给主人", at: fireAt() });
      return "设好了";
    };
    const data = await mkdtemp(join(tmpdir(), "rt-daily-"));
    const llm: LlmClient = { modelId: "fake", contextWindow: 100_000, maxOutput: 1000, call: async (ctx) => { const r = brain(ctx); return typeof r === "string" ? fauxAssistantMessage(r) : r; } };
    const home = await startHome({ data, llm, ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
    const done: TurnDone[] = [];
    home.subscribe((e) => e.type === "turn-done" && done.push(e.turn));
    await home.send(home.ownerDm("main"), ASK);
    await until(() => done.some((t) => isProactive(t)));
    const { jobs } = JSON.parse(readFileSync(join(data, "threads", "main", "jobs.json"), "utf8")) as { jobs: { schedule: { kind: string; expr?: string } }[] };
    expect(jobs.some((j) => j.schedule.kind === "cron" && j.schedule.expr === "0 21 * * *")).toBe(true);
    const push = done.find((t) => isProactive(t))!;
    expect(push.sources).toEqual(["schedule"]);
    expect(push.text).toContain("今日总结");
    await home.stop();
  }, 15_000);
});
