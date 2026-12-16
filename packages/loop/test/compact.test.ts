import { fauxAssistantMessage, fauxToolCall, normalizeContext, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { int, obj } from "@earendil-works/pi-schema";
import type { HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import {
  SUMMARY_PREFIX,
  SUMMARY_SECTIONS,
  checkSummary,
  createThread,
  historyReadTool,
  historySearchTool,
  pickCut,
  rebuildRequest,
  redact,
  type ThreadConfig,
  type ToolDefinition,
} from "../src/index.ts";
import { harness } from "./helpers.ts";

const bigTool = (chars: number): ToolDefinition<{ n: number }> => ({
  tool: { name: "big", description: "big output", parameters: obj({ n: int() }) },
  idempotent: true,
  async execute({ n }) {
    return { content: [{ type: "text", text: `${n}:` + "x".repeat(chars) }] };
  },
});

const small = { models: [{ id: "small", contextWindow: 4000, maxTokens: 500 }] };
// 清理永远不触发（clearMinChars 极大），直接测摘要
const compaction = { ratio: 0.5, cap: 150000, keepTailTokens: 300, clearMinChars: 1e9, clearAtLeastTokens: 100 };

const goodSummary = (extra = "") => SUMMARY_SECTIONS.map((h) => `${h}\n- 已处理 (#1)`).join("\n\n") + extra;
const isSummaryReq = (ctx: Context) => String(ctx.messages.at(-1)?.content).includes("<对话记录>");
const textOf = (ctx: Context) =>
  ctx.messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join(""))).join("\n");

type Opts = {
  steps: number;
  chars?: number;
  summaries?: string[];
  overflowAt?: number;
  ownerText?: string;
  beforeCompact?: ThreadConfig["beforeCompact"];
};

async function scenario(o: Opts) {
  const { faux, log, cfg } = await harness([bigTool(o.chars ?? 2000)], undefined, small);
  const mainSent: Context[] = [];
  const sumSent: Context[] = [];
  let step = 0;
  let overflowed = false;
  const responder = (ctx: Context): AssistantMessage => {
    if (isSummaryReq(ctx)) {
      sumSent.push(structuredClone(ctx));
      return fauxAssistantMessage(o.summaries?.[sumSent.length - 1] ?? goodSummary());
    }
    mainSent.push(structuredClone(ctx));
    if (o.overflowAt === step && !overflowed) {
      overflowed = true;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" });
    }
    if (step < o.steps) {
      const n = step++;
      return fauxAssistantMessage(fauxToolCall("big", { n }, { id: `c${n}` }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 200 }, () => responder));
  const t = await createThread({ ...cfg, limits: { compaction }, beforeCompact: o.beforeCompact });
  await t.send(o.ownerText ?? "开始干活");
  const stop = await t.whenIdle();
  const events = await log.readAll();
  const specs = [...cfg.tools.map((x) => x.tool), historyReadTool(log).tool, historySearchTool(log).tool];
  return { stop, events, mainSent, sumSent, log, specs };
}

const compactions = (events: HarnessEvent[]) =>
  events.filter((e): e is Extract<HarnessEvent, { type: "context/compacted" }> => e.type === "context/compacted");

describe("summary checkpoint", () => {
  it("cut never splits a tool call from its result", async () => {
    const { events } = await scenario({ steps: 8 });
    const cs = compactions(events);
    expect(cs.length).toBeGreaterThan(0);
    for (const c of cs) {
      const at = events.find((e) => e.seq === c.firstKeptSeq)!;
      expect(["inbox/received", "llm/response"]).toContain(at.type);
      for (const r of events) {
        if (r.type !== "tool/result" || r.seq < c.firstKeptSeq || r.seq > c.seq) continue;
        const owner = events.find((e) => e.type === "llm/response" && e.message.content.some((x) => x.type === "toolCall" && x.id === r.callId))!;
        expect(owner.seq).toBeGreaterThanOrEqual(c.firstKeptSeq);
      }
    }
  });

  it("pickCut falls back to the step that owns the last result", () => {
    const ev = (seq: number, type: string, extra: object = {}) => ({ seq, type, ...extra }) as unknown as HarnessEvent;
    const usage = { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 };
    const events = [
      ev(1, "inbox/received", { text: "hi" }),
      ev(2, "llm/response", { message: { stopReason: "toolUse", content: [], usage } }),
      ev(3, "tool/result", { content: [{ type: "text", text: "x".repeat(2000) }] }),
      ev(4, "llm/response", { message: { stopReason: "toolUse", content: [], usage } }),
      ev(5, "tool/call", {}),
      ev(6, "tool/started", {}),
      ev(7, "tool/result", { content: [{ type: "text", text: "x".repeat(2000) }] }),
    ];
    expect(pickCut(events, 300)).toBe(4);
  });

  it("compacts when over threshold and projects summary + tail", async () => {
    const { stop, events, mainSent } = await scenario({ steps: 8 });
    expect(stop).toBe("done");
    const c = compactions(events)[0]!;
    expect(c).toMatchObject({ fallback: false, model: expect.any(String) });
    expect(c.tokensBefore).toBeGreaterThanOrEqual(2000);
    // 压缩之后的第一次请求：第一条消息是摘要，开头是固定前言
    const after = events.find((e) => e.type === "llm/request" && e.seq > c.seq)!;
    const i = events.filter((e) => e.type === "llm/request").findIndex((e) => e.seq === after.seq);
    const first = mainSent[i]!.messages.find((m) => m.role === "user")!;
    expect(first.role).toBe("user");
    expect(String(first.content)).toContain(SUMMARY_PREFIX);
    expect(String(first.content)).toContain("## 当前目标");
    expect(textOf(mainSent[i]!)).not.toContain("0:xxxx"); // 被摘要掉的旧结果不在上下文里
  });

  it("owner messages are quoted verbatim by code", async () => {
    const { events, mainSent } = await scenario({ steps: 8, ownerText: "把 /srv/a.txt 改成 v3，记得别动 b 文件" });
    const c = compactions(events)[0]!;
    expect(c.summary).not.toContain("/srv/a.txt"); // 模型写的摘要里没有
    const i = events.filter((e) => e.type === "llm/request").findIndex((e) => e.seq > c.seq);
    expect(String(mainSent[i]!.messages.find((m) => m.role === "user")!.content)).toContain("把 /srv/a.txt 改成 v3，记得别动 b 文件");
  });

  it("second compaction updates the previous summary", async () => {
    const { events, sumSent } = await scenario({ steps: 16, summaries: [goodSummary("\n独一无二的第一份"), goodSummary(), goodSummary(), goodSummary()] });
    expect(compactions(events).length).toBeGreaterThanOrEqual(2);
    expect(textOf(sumSent[1]!)).toContain("独一无二的第一份");
  });

  it("summary request labels events with #seq", async () => {
    const { sumSent } = await scenario({ steps: 8 });
    expect(textOf(sumSent[0]!)).toMatch(/#\d+ /);
  });

  it("bad summary retried then falls back", async () => {
    const { stop, events, sumSent } = await scenario({ steps: 8, summaries: ["随便写写", "还是随便写写"] });
    expect(sumSent.length).toBeGreaterThanOrEqual(2);
    const c = compactions(events)[0]!;
    expect(c.fallback).toBe(true);
    expect(c.summary).toContain("big"); // 机械记录里有工具调用清单
    expect(stop).toBe("done");
  });

  it("overflow error triggers compaction and one retry", async () => {
    const { stop, events } = await scenario({ steps: 3, overflowAt: 2 });
    expect(stop).toBe("done");
    const err = events.find((e) => e.type === "llm/response" && e.message.stopReason === "error")!;
    const c = compactions(events).find((x) => x.seq > err.seq);
    expect(c).toBeDefined();
    const retry = events.find((e) => e.type === "llm/request" && e.seq > c!.seq)!;
    expect(retry.step).toBe(err.step);
  });

  it("thrash guard ends turn with context_full", async () => {
    // 单个结果就超过阈值：压缩也降不下来
    const { stop, events } = await scenario({ steps: 3, chars: 12000 });
    expect(stop).toBe("context_full");
    expect(events.at(-1)).toMatchObject({ type: "turn/end", stop: "context_full" });
  });

  it("beforeCompact receives the span; a throwing hook does not block", async () => {
    const spans: { fromSeq: number; toSeq: number }[] = [];
    const { stop, events } = await scenario({
      steps: 8,
      beforeCompact: async (span) => {
        spans.push(span);
        throw new Error("memory down");
      },
    });
    expect(stop).toBe("done");
    const c = compactions(events)[0]!;
    expect(spans[0]).toEqual({ fromSeq: 1, toSeq: c.firstKeptSeq - 1 });
  });

  it("secrets are redacted from summary", async () => {
    const leaky = goodSummary("\n密钥 sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 和 AKIAIOSFODNN7EXAMPLE");
    const { events } = await scenario({ steps: 8, summaries: [leaky] });
    const c = compactions(events)[0]!;
    expect(c.summary).not.toContain("sk-ant-api03-abcdefghijklmnop");
    expect(c.summary).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redact("Authorization: Bearer abc.def.ghi123456")).not.toContain("abc.def.ghi123456");
  });

  it("checkSummary rejects missing sections and unknown citations", () => {
    const events = [{ seq: 1 }, { seq: 2 }] as HarnessEvent[];
    expect(checkSummary(goodSummary(), events)).toBeNull();
    expect(checkSummary("## 当前目标\n只有一节", events)).toMatch(/缺/);
    expect(checkSummary(goodSummary(" (#99)"), events)).toMatch(/#99/);
  });

  it("checkSummary only checks (#n) citations, not ids like PR #4821", () => {
    const events = [{ seq: 1 }, { seq: 2 }] as HarnessEvent[];
    expect(checkSummary(goodSummary("\n- 合并了 PR #4821，关联 issue #77"), events)).toBeNull();
    expect(checkSummary(goodSummary("\n- 做完了 (#2, #99)"), events)).toMatch(/#99/);
    expect(checkSummary(goodSummary("\n- 做完了（#1，#98）"), events)).toMatch(/#98/);
  });

  it("abort during compaction writes no checkpoint and ends the turn aborted", async () => {
    const { faux, log, cfg } = await harness([bigTool(2000)], undefined, small);
    let step = 0;
    let t: Awaited<ReturnType<typeof createThread>> | undefined;
    faux.setResponses(
      Array.from({ length: 50 }, () => (ctx: Context) => {
        if (isSummaryReq(ctx)) {
          t!.abort();
          return fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "aborted" });
        }
        const n = step++;
        return fauxAssistantMessage(fauxToolCall("big", { n }, { id: `c${n}` }), { stopReason: "toolUse" });
      }),
    );
    t = await createThread({ ...cfg, limits: { compaction } });
    await t.send("开始");
    expect(await t.whenIdle()).toBe("aborted");
    const events = await log.readAll();
    expect(events.some((e) => e.type === "context/compacted")).toBe(false);
    // 叫停之后不再发新的模型请求
    const lastReq = events.findLast((e) => e.type === "llm/request")!;
    expect(events.slice(events.indexOf(lastReq)).some((e) => e.type === "llm/response" && e.message.stopReason === "aborted")).toBe(false);
  });

  it("a context_full turn does not brick the next turn", async () => {
    const { faux, log, cfg } = await harness([bigTool(12000)], undefined, small);
    let step = 0;
    faux.setResponses(
      Array.from({ length: 50 }, () => (ctx: Context) => {
        if (isSummaryReq(ctx)) return fauxAssistantMessage(goodSummary());
        if (step < 3) {
          const n = step++;
          return fauxAssistantMessage(fauxToolCall("big", { n }, { id: `c${n}` }), { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("回来了");
      }),
    );
    const t = await createThread({ ...cfg, limits: { compaction } });
    await t.send("开始");
    expect(await t.whenIdle()).toBe("context_full");
    step = 99;
    await t.send("你好");
    expect(await t.whenIdle()).toBe("done");
    const turn2 = (await log.readAll()).filter((e) => e.turn === 2);
    expect(turn2.some((e) => e.type === "llm/request")).toBe(true);
  });

  it("an oversized owner message is clipped in context but kept whole for history_read", async () => {
    const { faux, log, cfg } = await harness([bigTool(10)], undefined, small);
    const sent: Context[] = [];
    faux.setResponses([
      (ctx: Context) => {
        sent.push(structuredClone(ctx));
        return fauxAssistantMessage("看到了");
      },
    ]);
    const t = await createThread({ ...cfg, limits: { compaction: { ...compaction, maxMessageChars: 1000 } } });
    const huge = "开头" + "日志行\n".repeat(4000) + "结尾";
    await t.send(huge);
    expect(await t.whenIdle()).toBe("done");
    const user = String(sent[0]!.messages.find((m) => m.role === "user")!.content);
    expect(user.length).toBeLessThan(1200);
    expect(user).toContain("开头");
    expect(user).toContain("结尾");
    expect(user).toMatch(/history_read/);
    const seq = Number(/history_read 读事件 #(\d+)/.exec(user)![1]); // 照着提示里给的编号去读
    const out = await historyReadTool(log).execute({ seq }, { cwd: "/", signal: new AbortController().signal, key: log.key });
    const text = out.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(text).toContain("日志行\n".repeat(100));
  });

  it("rebuild matches after compaction", async () => {
    const { events, mainSent, specs } = await scenario({ steps: 8 });
    const reqs = events.filter((e) => e.type === "llm/request");
    expect(reqs).toHaveLength(mainSent.length);
    for (const [i, r] of reqs.entries()) expect(normalizeContext(rebuildRequest(events, r.seq, specs))).toEqual(mainSent[i]);
  });

  it("overflow retry respects the budget", async () => {
    const { withCost } = await import("./helpers.ts");
    const { faux, log, cfg } = await harness([bigTool(10)], undefined, small);
    let summaries = 0;
    faux.setResponses(
      Array.from({ length: 10 }, () => (ctx: Context) => {
        if (isSummaryReq(ctx)) {
          summaries++;
          return fauxAssistantMessage(goodSummary());
        }
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" });
      }),
    );
    const t = await createThread({ ...cfg, llm: withCost(cfg.llm, 1), budget: { dailyUsd: 0.5, timezone: "Asia/Shanghai" }, limits: { compaction } });
    await t.send("开始");
    expect(await t.whenIdle()).toBe("budget");
    expect(summaries).toBe(0);
    expect((await log.readAll()).at(-1)).toMatchObject({ type: "turn/end", stop: "budget" });
  });
});
