import { copyFile, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { openJsonlEventLog, type EventLog, type HarnessEvent, type LlmClient, type ThreadKey } from "@retinuum/core";
import { assistantText, contextTokens, createThread, estimateTokens, type ToolDefinition } from "@retinuum/loop";

/** 夹具：一段合成的长对话 + 针对其中埋点的问题。数据全是虚构的。 */
export type Turn =
  | { owner: string }
  | { assistant: string }
  /** pad：在结果后面补这么多行无关日志，模拟大块工具输出。 */
  | { tool: { name: string; args: ToolCall["arguments"]; result: string; pad?: number }; say?: string };
export type Question = { id: string; kind: string; q: string; expect: string[] };
export type Fixture = { name: string; systemPrompt: string; turns: Turn[]; questions: Question[] };

export type Verdict = {
  id: string;
  kind: string;
  correct: boolean;
  answer: string;
  /** 答案的出处：模型写的摘要里有 / 代码附上的主人原话里有 / 在原样保留的尾部 / 用 history_read 翻过。 */
  inSummary: boolean;
  inQuotes: boolean;
  inTail: boolean;
  historyRead: number[];
};
export type Report = {
  fixture: string;
  compaction: { tokensBefore: number; tokensAfter: number; fallback: boolean; summary: string };
  verdicts: Verdict[];
};

const key: ThreadKey = { persona: "main", thread: "compact-eval", trust: { kind: "owner", id: "eval" } };
const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();

export function judge(expect: string[], text: string): { correct: boolean } {
  return { correct: expect.some((x) => norm(text).includes(norm(x))) };
}

export async function loadFixtures(dir: string): Promise<Fixture[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8")) as Fixture));
}

function padLines(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    const mm = String(Math.floor(i / 60) % 60).padStart(2, "0");
    const ss = String(i % 60).padStart(2, "0");
    lines.push(`2026-12-14T10:${mm}:${ss} INFO worker-${i % 7} heartbeat ok latency=${(i * 37) % 250}ms queue=${(i * 13) % 40}`);
  }
  return lines.join("\n");
}

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], input: number): AssistantMessage {
  const output = estimateTokens(JSON.stringify(content));
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "fixture",
    model: "fixture",
    stopReason,
    timestamp: 0,
    usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

/** 把夹具写成事件日志，格式和真实运行时一样；合成回复带估算用量，压缩阈值才算得准。 */
export async function buildLog(log: EventLog, fx: Fixture, toolNames: string[]): Promise<void> {
  let turn = 0;
  let step = 0;
  let calls = 0;
  let open = false;
  const close = async () => {
    if (open) await log.append({ type: "turn/end", stop: "done" }, { turn });
    open = false;
  };
  const used = async () => contextTokens(await log.readAll(), log.lastSeq(), []);
  await log.append({ type: "context/snapshot", systemPrompt: fx.systemPrompt, toolNames });
  for (const t of fx.turns) {
    if ("owner" in t) {
      await close();
      turn++;
      step = 0;
      open = true;
      await log.append({ type: "inbox/received", source: "owner", text: t.owner, external: false, mode: "steer" }, { turn });
      await log.append({ type: "turn/start" }, { turn });
    } else if ("tool" in t) {
      const at = { turn, step: ++step };
      const call: ToolCall = { type: "toolCall", id: `f${++calls}`, name: t.tool.name, arguments: t.tool.args };
      const content: AssistantMessage["content"] = t.say ? [{ type: "text", text: t.say }, call] : [call];
      await log.append({ type: "llm/response", message: reply(content, "toolUse", await used()) }, at);
      await log.append({ type: "tool/call", callId: call.id, name: call.name, args: call.arguments, parsedArgs: call.arguments }, at);
      await log.append({ type: "tool/started", callId: call.id }, at);
      const text = t.tool.pad ? `${t.tool.result}\n${padLines(t.tool.pad)}` : t.tool.result;
      await log.append({ type: "tool/result", callId: call.id, name: call.name, content: [{ type: "text", text }], isError: false }, at);
    } else {
      await log.append({ type: "llm/response", message: reply([{ type: "text", text: t.assistant }], "stop", await used()) }, { turn, step: ++step });
    }
  }
  await close();
}

/** 夹具里出现过的工具都给一个占位定义（有些服务商要求历史里的工具调用必须有定义），不能真执行。 */
function stubTools(fx: Fixture): ToolDefinition[] {
  const names = [...new Set(fx.turns.flatMap((t) => ("tool" in t ? [t.tool.name] : [])))];
  return names.map((name) => ({
    tool: { name, description: `${name}（评测环境，不可执行）`, parameters: { type: "object", properties: {} } },
    idempotent: true,
    async execute() {
      return { content: [{ type: "text", text: "评测环境不能执行这个工具，请根据已有信息或 history_read 回答。" }], isError: true };
    },
  }));
}

const textOfEvents = (events: HarnessEvent[]) =>
  events
    .map((e) =>
      e.type === "inbox/received" || e.type === "notice"
        ? e.text
        : e.type === "tool/result"
          ? e.content.map((c) => (c.type === "text" ? c.text : "")).join("")
          : e.type === "llm/response"
            ? JSON.stringify(e.message.content)
            : "",
    )
    .join("\n");

/**
 * 1. 夹具写成日志；2. 把阈值压到上下文的 60%，跑一轮热身，触发一次压缩；
 * 3. 每个问题在压缩后日志的副本上单独问（互不影响），阈值放开不再压缩；4. 判分并标出处。
 */
export async function runFixture(llm: LlmClient, fx: Fixture, dir: string): Promise<Report> {
  const tools = stubTools(fx);
  const base = join(dir, `${fx.name}.jsonl`);
  const log = await openJsonlEventLog(base, key);
  await buildLog(log, fx, [...tools.map((t) => t.tool.name), "history_read"]);
  const before = contextTokens(await log.readAll(), log.lastSeq(), []);

  const cfg = { llm, tools, systemPrompt: fx.systemPrompt, cwd: dir };
  // 评测一问一答，不需要合并窗口
  const warm = await createThread({
    inbox: { debounceMs: 0 },
    ...cfg,
    log,
    limits: { compaction: { ratio: 1, cap: Math.floor(before * 0.6), keepTailTokens: Math.floor(before * 0.1), clearMinChars: 1e9, clearAtLeastTokens: 0 } },
  });
  await warm.send("（评测热身）请只回复一个字：好");
  await warm.whenIdle();
  const events = await log.readAll();
  const comp = events.findLast((e) => e.type === "context/compacted");
  if (comp?.type !== "context/compacted") throw new Error(`${fx.name}: 热身没有触发压缩`);
  const tokensAfter = contextTokens(events, log.lastSeq(), tools.map((t) => t.tool));
  const quotes = events.filter((e) => e.seq < comp.firstKeptSeq && e.type === "inbox/received" && e.source === "owner");
  const tail = events.filter((e) => e.seq >= comp.firstKeptSeq && e.seq < comp.seq);

  const verdicts: Verdict[] = [];
  for (const q of fx.questions) {
    const path = join(dir, `${fx.name}.${q.id}.jsonl`);
    await copyFile(base, path);
    const qlog = await openJsonlEventLog(path, key);
    const n = qlog.lastSeq();
    const t = await createThread({ ...cfg, log: qlog, inbox: { debounceMs: 0 }, limits: { maxSteps: 6, compaction: { ratio: 1, cap: 1e9 } } });
    await t.send(`根据我们之前的对话回答，尽量简短：${q.q}`);
    await t.whenIdle();
    const added = (await qlog.readAll()).filter((e) => e.seq > n);
    const last = added.findLast((e) => e.type === "llm/response");
    const answer = last?.type === "llm/response" ? assistantText(last.message) : "";
    const historyRead = added.flatMap((e) =>
      e.type === "tool/call" && e.name === "history_read" ? [Number((e.parsedArgs as { seq?: number } | undefined)?.seq)] : [],
    );
    verdicts.push({
      id: q.id,
      kind: q.kind,
      answer,
      correct: judge(q.expect, answer).correct,
      inSummary: judge(q.expect, comp.summary).correct,
      inQuotes: judge(q.expect, textOfEvents(quotes)).correct,
      inTail: judge(q.expect, textOfEvents(tail)).correct,
      historyRead,
    });
  }
  return { fixture: fx.name, compaction: { tokensBefore: before, tokensAfter, fallback: comp.fallback, summary: comp.summary }, verdicts };
}

/** 报告：每题对错和出处，加压缩前后 token。 */
export function renderReport(model: string, reports: Report[]): string {
  const total = reports.flatMap((r) => r.verdicts);
  const score = total.filter((v) => v.correct).length;
  const src = (v: Verdict) =>
    [v.inSummary && "摘要", v.inQuotes && "主人原话", v.inTail && "尾部", v.historyRead.length && `history_read #${v.historyRead.join(",#")}`]
      .filter(Boolean)
      .join(" + ") || "无";
  const out = [`# 压缩评测 · ${model} · ${new Date().toISOString().slice(0, 10)}`, "", `总分 ${score}/${total.length}`, ""];
  for (const r of reports) {
    const c = r.compaction;
    out.push(
      `## ${r.fixture}`,
      "",
      `压缩前 ${c.tokensBefore} token → 压缩后 ${c.tokensAfter} token${c.fallback ? "（摘要失败，用了机械记录）" : ""}；得分 ${r.verdicts.filter((v) => v.correct).length}/${r.verdicts.length}`,
      "",
      "| 题 | 类型 | 结果 | 答案出处 | 模型回答 |",
      "|---|---|---|---|---|",
      ...r.verdicts.map((v) => `| ${v.id} | ${v.kind} | ${v.correct ? "✓" : "✗"} | ${src(v)} | ${v.answer.replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 80)} |`),
      "",
      "<details><summary>摘要全文</summary>",
      "",
      c.summary,
      "",
      "</details>",
      "",
    );
  }
  return out.join("\n");
}
