import { fauxAssistantMessage, fauxToolCall, normalizeContext, type Context } from "@earendil-works/pi-ai";
import { int, obj } from "@earendil-works/pi-schema";
import type { HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { createThread, historyReadTool, historySearchTool, planClear, rebuildRequest, type ToolDefinition } from "../src/index.ts";
import { harness } from "./helpers.ts";

/** 每次返回 2000 个字符（约 500 token）的大工具。 */
const bigTool: ToolDefinition<{ n: number }> = {
  tool: { name: "big", description: "big output", parameters: obj({ n: int() }) },
  idempotent: true,
  async execute({ n }) {
    return { content: [{ type: "text", text: `${n}:` + "x".repeat(2000) }] };
  },
};

const small = { models: [{ id: "small", contextWindow: 4000, maxTokens: 500 }] };
const compaction = { ratio: 0.5, cap: 150000, keepTailTokens: 300, clearMinChars: 200, clearAtLeastTokens: 100 };
const PLACEHOLDER = /^\[旧工具输出已清除，原文见事件 #(\d+)，需要时用 history_read 取回\]$/;

/** 模型连调 steps 次 big（参数不同，避开打转检测），然后回答 done；记录每次发给模型的上下文。 */
async function run(steps: number, limits = { compaction }) {
  const { faux, log, cfg } = await harness([bigTool], undefined, small);
  const sent: Context[] = [];
  faux.setResponses([
    ...Array.from({ length: steps }, (_, i) => (ctx: Context) => {
      sent.push(structuredClone(ctx));
      return fauxAssistantMessage(fauxToolCall("big", { n: i }, { id: `c${i}` }), { stopReason: "toolUse" });
    }),
    (ctx: Context) => {
      sent.push(structuredClone(ctx));
      return fauxAssistantMessage("done");
    },
  ]);
  const t = await createThread({ ...cfg, limits });
  await t.send("go");
  expect(await t.whenIdle()).toBe("done");
  return { log, sent, events: await log.readAll(), tools: cfg.tools };
}

const resultTexts = (ctx: Context) =>
  ctx.messages.flatMap((m) => (m.role === "toolResult" ? [m.content.map((c) => (c.type === "text" ? c.text : "")).join("")] : []));

describe("tool result clearing", () => {
  it("clears old large tool results when over threshold", async () => {
    const { events, sent } = await run(6);
    const cleared = events.find((e) => e.type === "context/cleared");
    expect(cleared).toBeDefined();
    const last = resultTexts(sent.at(-1)!);
    expect(last.at(-1)).toMatch(/^5:x+$/); // 最近的结果原样
    const placeholders = last.filter((t) => PLACEHOLDER.test(t));
    expect(placeholders.length).toBeGreaterThan(0);
    // 占位里的编号指向原来那条 tool/result
    const seq = Number(PLACEHOLDER.exec(placeholders[0]!)![1]);
    expect(events.find((e) => e.seq === seq)).toMatchObject({ type: "tool/result" });
  });

  it("rebuild still matches after clearing", async () => {
    const { events, sent, tools } = await run(6);
    const specs = [...tools.map((t) => t.tool), historyReadTool(null as never).tool, historySearchTool(null as never).tool].filter(
      (t, i, a) => a.findIndex((x) => x.name === t.name) === i,
    );
    const reqs = events.filter((e) => e.type === "llm/request");
    expect(reqs).toHaveLength(sent.length);
    for (const [i, r] of reqs.entries()) expect(normalizeContext(rebuildRequest(events, r.seq, specs))).toEqual(sent[i]);
  });

  it("does nothing below threshold", async () => {
    const { events } = await run(2);
    expect(events.some((e) => e.type === "context/cleared")).toBe(false);
  });

  it("skips clearing below clearAtLeastTokens", () => {
    const events = [
      { seq: 1, type: "tool/result", callId: "a", name: "big", content: [{ type: "text", text: "y".repeat(300) }], isError: false },
      { seq: 2, type: "tool/result", callId: "b", name: "big", content: [{ type: "text", text: "y".repeat(300) }], isError: false },
    ] as HarnessEvent[];
    expect(planClear(events, 3, { clearMinChars: 200, clearAtLeastTokens: 1000 })).toEqual([]);
    expect(planClear(events, 3, { clearMinChars: 200, clearAtLeastTokens: 100 })).toEqual([1, 2]);
    expect(planClear(events, 2, { clearMinChars: 200, clearAtLeastTokens: 50 })).toEqual([1]); // 保留区内不清
  });

  it("history_read returns original text of cleared result", async () => {
    const { log, events } = await run(6);
    const cleared = events.find((e) => e.type === "context/cleared");
    const seq = (cleared as { seqs: number[] }).seqs[0]!;
    const out = await historyReadTool(log).execute({ seq }, { cwd: "/", signal: new AbortController().signal, key: log.key });
    const text = out.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(text).toContain(`#${seq}`);
    expect(text).toMatch(/\d:x{2000}/);
  });

  it("history_read pages very long text with offset", async () => {
    const { openJsonlEventLog } = await import("@retinuum/core");
    const { key, tempLogPath } = await import("./helpers.ts");
    const log = await openJsonlEventLog(await tempLogPath(), key);
    const long = "a".repeat(20000) + "b".repeat(20000) + "c".repeat(10000);
    const e = await log.append({ type: "inbox/received", source: "owner", text: "截断版", fullText: long, external: false, mode: "steer" });
    const read = async (offset?: number) =>
      (await historyReadTool(log).execute({ seq: e.seq, offset }, { cwd: "/", signal: new AbortController().signal, key })).content
        .map((c) => (c.type === "text" ? c.text : ""))
        .join("");
    const first = await read();
    expect(first).toContain("a".repeat(20000));
    expect(first).not.toContain("bbbbb");
    expect(first).toContain("继续读用 offset=20000");
    const last = await read(40000);
    expect(last).toContain("c".repeat(10000));
    expect(last).not.toContain("继续读");
  });

  it("history_read caps the total size of a multi-event read", async () => {
    const { openJsonlEventLog } = await import("@retinuum/core");
    const { key, tempLogPath } = await import("./helpers.ts");
    const log = await openJsonlEventLog(await tempLogPath(), key);
    for (let i = 0; i < 20; i++) await log.append({ type: "notice", text: String(i % 10).repeat(15000) });
    const out = await historyReadTool(log).execute({ seq: 1, count: 20 }, { cwd: "/", signal: new AbortController().signal, key });
    const t = out.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(t.length).toBeLessThan(25_000);
    expect(t).toMatch(/#\d+ 起的条目没有显示/);
  });
});
