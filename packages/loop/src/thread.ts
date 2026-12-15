import { validateToolArguments, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { EventBody, EventLog, HarnessEvent, InboxSource, LlmClient, LlmDelta, StopReason } from "@retinuum/core";
import { planClear, tailStart, threshold, type CompactionLimits } from "./compact.ts";
import { historyReadTool } from "./history.ts";
import { contextTokens } from "./tokens.ts";
import { defaultLimits, repeatCount, spentToday, type BudgetSource, type Limits } from "./gates.ts";
import { projectContext } from "./project.ts";
import { INTERRUPTED_TEXT, planResume, type ResumePlan } from "./resume.ts";
import type { ToolDefinition, ToolOutput } from "./tool.ts";

export interface ThreadConfig {
  log: EventLog;
  llm: LlmClient;
  tools: ToolDefinition[];
  systemPrompt: string;
  cwd: string;
  limits?: Partial<Omit<Limits, "compaction">> & { compaction?: Partial<CompactionLimits> };
  budget?: BudgetSource;
}

export type ThreadEvent =
  | { type: "delta"; delta: LlmDelta } // 只推送，不落盘
  | { type: "logged"; event: HarnessEvent } // 每条事件落盘之后推送
  | { type: "idle" };

export type SendOptions = { source?: InboxSource; mode?: "steer" | "followUp"; external?: boolean };

export interface ThreadRunner {
  send(text: string, opts?: SendOptions): Promise<void>;
  subscribe(fn: (e: ThreadEvent) => void): () => void;
  /** 只停当前这一轮：掐断模型流、杀掉运行中的工具；排队的消息留到下次 send 再处理。 */
  abort(): void;
  /** 等到循环停下；返回最近一轮的停止原因。 */
  whenIdle(): Promise<StopReason | undefined>;
}

type Pending = { text: string; source: InboxSource; mode: "steer" | "followUp"; external: boolean };
type At = { turn: number; step?: number };
/** 一批工具调用的共享状态：叫停后剩下的调用不再执行；提醒等整批结果写完再发。 */
type Batch = { halt?: StopReason; notices: string[] };

const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function createThread(cfg: ThreadConfig): Promise<ThreadRunner> {
  const { log, llm } = cfg;
  const limits: Limits = { ...defaultLimits, ...cfg.limits, compaction: { ...defaultLimits.compaction, ...cfg.limits?.compaction } };
  // history_read 总是在：清理和摘要的占位文本都指望它取回原文
  const tools = cfg.tools.some((t) => t.tool.name === "history_read") ? cfg.tools : [...cfg.tools, historyReadTool(log) as ToolDefinition];
  const toolMap = new Map(tools.map((t) => [t.tool.name, t]));
  const toolSpecs = tools.map((t) => t.tool);
  const listeners = new Set<(e: ThreadEvent) => void>();
  const steerQ: Pending[] = []; // 插话：下次调模型前进上下文
  const followQ: Pending[] = []; // 排队：本轮结束后开新一轮
  let ac: AbortController | undefined; // 当前这一轮的中断开关
  let running: Promise<void> | undefined;
  let lastStop: StopReason | undefined;
  let turn = Math.max(0, ...(await log.readAll()).map((e) => e.turn ?? 0));

  const emit = (e: ThreadEvent) => listeners.forEach((fn) => fn(e));
  const append = async (body: EventBody, at: At) => {
    const event = await log.append(body, at);
    emit({ type: "logged", event });
    return event;
  };

  /** 冻结的前缀：和日志里最近一条 snapshot 相同就复用，变了才写新的。 */
  async function snapshotSeq(at: At): Promise<number> {
    const toolNames = toolSpecs.map((t) => t.name);
    const last = (await log.readAll()).findLast((e) => e.type === "context/snapshot");
    if (
      last?.type === "context/snapshot" &&
      last.systemPrompt === cfg.systemPrompt &&
      JSON.stringify(last.toolNames) === JSON.stringify(toolNames)
    )
      return last.seq;
    return (await append({ type: "context/snapshot", systemPrompt: cfg.systemPrompt, toolNames }, at)).seq;
  }

  /**
   * 先校验（无副作用），再写 tool/call；真要执行时写 tool/started；最后写 tool/result。没执行的调用不会有 started。
   * logged：续跑时这条 tool/call 已经在日志里，不再重写，打转计数也不再加一。
   */
  async function runCall(call: ToolCall, at: At, truncated: boolean, batch: Batch, logged = false) {
    const def = toolMap.get(call.name);
    let parsedArgs: unknown;
    let rejected: ToolOutput | undefined;
    const repeats = repeatCount(await log.readAll(), call.name, call.arguments) + (logged ? 0 : 1);
    if (!batch.halt && ac!.signal.aborted) batch.halt = "aborted";
    if (batch.halt) {
      rejected = fail(batch.halt === "aborted" ? "已中断，未执行。" : "本轮已停止，未执行。");
    } else if (repeats >= limits.repeatStop) {
      batch.halt = "loop_detected";
      rejected = fail(`已连续 ${repeats} 次用相同参数调用 ${call.name}，判定为原地打转，本轮停止。`);
    } else if (truncated) {
      rejected = fail("回复因长度上限被截断，这个工具调用的参数可能不完整，未执行。请缩短内容后重试。");
    } else if (!def) {
      rejected = fail(`未知工具 ${call.name}。可用工具：${[...toolMap.keys()].join(", ")}`);
    } else {
      try {
        parsedArgs = validateToolArguments(def.tool, call);
      } catch (err) {
        rejected = fail(`参数不合法：${errText(err)}`);
      }
    }
    if (!logged) await append({ type: "tool/call", callId: call.id, name: call.name, args: call.arguments, parsedArgs }, at);

    if (repeats === limits.repeatWarn)
      batch.notices.push(`你已连续 ${repeats} 次用相同参数调用 ${call.name}，重复调用不会得到不同结果。换个思路，或停下来说明卡在哪里。`);
    let out: ToolOutput;
    if (rejected) {
      out = rejected;
    } else {
      await append({ type: "tool/started", callId: call.id }, at);
      try {
        out = await def!.execute(parsedArgs, { cwd: cfg.cwd, signal: ac!.signal, key: log.key });
      } catch (err) {
        out = fail(errText(err));
      }
    }
    await append({ type: "tool/result", callId: call.id, name: call.name, content: out.content, isError: out.isError ?? false }, at);
  }

  /** 跑完一条回复里的工具调用；返回本轮该停的原因（没有则继续下一步）。resume：续跑时已有结果的跳过、中断的补结果。 */
  async function runBatch(
    message: AssistantMessage,
    at: Required<At>,
    resume?: { done: Set<string>; interrupted: Set<string>; logged: Set<string> },
  ): Promise<StopReason | undefined> {
    const calls = message.content.filter((c): c is ToolCall => c.type === "toolCall");
    const batch: Batch = { notices: [] };
    for (const call of calls) {
      if (resume?.done.has(call.id)) continue;
      if (resume?.interrupted.has(call.id)) {
        await append({ type: "tool/result", callId: call.id, name: call.name, content: fail(INTERRUPTED_TEXT).content, isError: true }, at);
        continue;
      }
      await runCall(call, at, message.stopReason === "length", batch, resume?.logged.has(call.id) ?? false);
    }
    for (const text of batch.notices) await append({ type: "notice", text }, at);
    return batch.halt ?? (at.step >= limits.maxSteps ? "max_steps" : undefined);
  }

  async function end(stop: StopReason, error?: string): Promise<StopReason> {
    await append(error === undefined ? { type: "turn/end", stop } : { type: "turn/end", stop, error }, { turn });
    return stop;
  }

  /** 压缩第 1 层：超过阈值时，把保留区之前的大块旧工具输出换成占位（只追加 context/cleared，日志不改）。 */
  async function maybeClear(at: At) {
    const all = await log.readAll();
    if (contextTokens(all, log.lastSeq(), toolSpecs) < threshold(llm, limits.compaction)) return;
    const seqs = planClear(all, tailStart(all, limits.compaction.keepTailTokens), limits.compaction);
    if (seqs.length) await append({ type: "context/cleared", seqs }, at);
  }

  /** 从第 from 步开始转，直到本轮结束。 */
  async function steps(from: number, snap: number): Promise<StopReason> {
    for (let step = from; ; step++) {
      const at = { turn, step };
      if (ac!.signal.aborted) return end("aborted");
      for (const m of steerQ.splice(0)) await append({ type: "inbox/received", ...m }, at);
      if (cfg.budget && spentToday(await log.readAll(), cfg.budget.timezone, new Date()) >= cfg.budget.dailyUsd) return end("budget");
      await maybeClear(at);
      const upToSeq = log.lastSeq();
      await append({ type: "llm/request", model: llm.modelId, snapshotSeq: snap, upToSeq }, at);
      const message = await llm.call(projectContext(await log.readAll(), upToSeq, toolSpecs), {
        signal: ac!.signal,
        onDelta: (delta) => emit({ type: "delta", delta }),
      });
      await append({ type: "llm/response", message }, at);
      const u = message.usage;
      await append({ type: "budget/charged", usd: u.cost.total, inputTokens: u.input, outputTokens: u.output, model: llm.modelId }, at);

      if (message.stopReason === "error" || message.stopReason === "aborted") return end(message.stopReason, message.errorMessage);
      if (!message.content.some((c) => c.type === "toolCall")) return end("done");
      const halt = await runBatch(message, at);
      if (halt) return end(halt);
    }
  }

  async function runTurn(first: Pending): Promise<StopReason> {
    turn++;
    await append({ type: "inbox/received", ...first }, { turn });
    await append({ type: "turn/start" }, { turn });
    return steps(1, await snapshotSeq({ turn }));
  }

  /** 进程重启后，把上次没跑完的那一轮接着跑完。 */
  async function resumeTurn(plan: Exclude<ResumePlan, { kind: "clean" }>): Promise<StopReason> {
    const snap = await snapshotSeq({ turn });
    if (plan.kind === "end") return end(plan.stop, plan.error);
    if (plan.kind === "retry-llm") return steps(plan.step, snap);
    if (plan.kind === "continue") return steps(plan.step + 1, snap);
    const inStep = (await log.readAll()).filter((e) => e.turn === plan.turn && e.step === plan.step);
    const res = inStep.findLast((e) => e.type === "llm/response");
    if (res?.type !== "llm/response") throw new Error("resume: llm/response missing");
    const ids = (type: string) => new Set(inStep.flatMap((e) => (e.type === type && "callId" in e && typeof e.callId === "string" ? [e.callId] : [])));
    const at = { turn, step: plan.step };
    const halt = await runBatch(res.message, at, { done: ids("tool/result"), interrupted: new Set(plan.interrupted), logged: ids("tool/call") });
    return halt ? end(halt) : steps(plan.step + 1, snap);
  }

  /** 跑一轮；异常也记成 turn/end。 */
  async function guarded(run: () => Promise<StopReason>): Promise<StopReason> {
    ac = new AbortController();
    try {
      lastStop = await run();
    } catch (err) {
      lastStop = "error";
      await append({ type: "turn/end", stop: "error", error: errText(err) }, { turn }).catch(() => {});
    }
    return lastStop;
  }

  async function drain(resume?: Exclude<ResumePlan, { kind: "clean" }>) {
    let stop = resume ? await guarded(() => resumeTurn(resume)) : undefined;
    while (stop !== "aborted") {
      // 主人叫停：排队的留着，等下一次 send
      const next = steerQ.shift() ?? followQ.shift();
      if (!next) break;
      stop = await guarded(() => runTurn(next));
    }
    ac = undefined;
    running = undefined;
    emit({ type: "idle" });
  }

  const plan = planResume(await log.readAll(), (name) => toolMap.get(name)?.idempotent ?? false);
  if (plan.kind !== "clean") running = drain(plan);

  return {
    async send(text, opts = {}) {
      const m: Pending = { text, source: opts.source ?? "owner", mode: opts.mode ?? "steer", external: opts.external ?? false };
      (m.mode === "steer" ? steerQ : followQ).push(m);
      running ??= drain();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort() {
      ac?.abort();
    },
    async whenIdle() {
      while (running) await running;
      return lastStop;
    },
  };
}
