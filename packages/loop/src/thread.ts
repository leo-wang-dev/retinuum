import { isContextOverflow, validateToolArguments, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { reapOrphan, type EventBody, type EventLog, type HarnessEvent, type InboxSource, type LlmClient, type LlmDelta, type StopReason } from "@retinuum/core";
import {
  assistantText,
  checkSummary,
  fallbackSummary,
  pickCut,
  planClear,
  redact,
  summaryRequest,
  tailStart,
  threshold,
  type CompactionLimits,
} from "./compact.ts";
import { historyReadTool } from "./history.ts";
import { contextTokens } from "./tokens.ts";
import { defaultLimits, repeatCount, spentToday, type BudgetSource, type Limits } from "./gates.ts";
import { projectContext } from "./project.ts";
import { INTERRUPTED_TEXT, KILLED_NOTE, lastTurn, planResume, type ResumePlan } from "./resume.ts";
import type { ToolDefinition, ToolOutput } from "./tool.ts";

export interface ThreadConfig {
  log: EventLog;
  llm: LlmClient;
  tools: ToolDefinition[];
  systemPrompt: string;
  cwd: string;
  limits?: Partial<Omit<Limits, "compaction">> & { compaction?: Partial<CompactionLimits> };
  budget?: BudgetSource;
  /** 写摘要前，把即将被摘要的那一段交给记忆模块（如 claude-mem）。超时或出错只记日志，不阻塞压缩。 */
  beforeCompact?: (span: { fromSeq: number; toSeq: number }) => Promise<void>;
}

const HOOK_TIMEOUT_MS = 10_000;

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
const ABORTED_TEXT = "已中断，未执行。";
const STOPPED_TEXT = "本轮已停止，未执行。";
const LOOP_MARK = "判定为原地打转";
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
  let abortRequested = false; // 本次运行里主人按过停止
  let sentAfterAbort = false; // 按停止之后又发来了消息
  let turn = lastTurn(await log.readAll());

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
      rejected = fail(batch.halt === "aborted" ? ABORTED_TEXT : STOPPED_TEXT);
    } else if (repeats >= limits.repeatStop) {
      batch.halt = "loop_detected";
      rejected = fail(`已连续 ${repeats} 次用相同参数调用 ${call.name}，${LOOP_MARK}，本轮停止。`);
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
        out = await def!.execute(parsedArgs, {
          cwd: cfg.cwd,
          signal: ac!.signal,
          key: log.key,
          onProcess: async (p) => void (await append({ type: "tool/process", callId: call.id, ...p }, at)),
        });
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
    resume?: { done: Set<string>; interrupted: Set<string>; logged: Set<string>; halt?: StopReason },
  ): Promise<StopReason | undefined> {
    const calls = message.content.filter((c): c is ToolCall => c.type === "toolCall");
    const batch: Batch = resume?.halt ? { notices: [], halt: resume.halt } : { notices: [] };
    for (const call of calls) {
      if (resume?.done.has(call.id)) continue;
      if (resume?.interrupted.has(call.id)) {
        // 上次进程被杀时这个调用起的进程组可能还在跑，输出已无人接收：直接杀掉，让状态确定下来
        let text = INTERRUPTED_TEXT;
        for (const e of await log.readAll())
          if (e.type === "tool/process" && e.callId === call.id && reapOrphan(e) === "killed") text += KILLED_NOTE(e.pgid);
        await append({ type: "tool/result", callId: call.id, name: call.name, content: fail(text).content, isError: true }, at);
        continue;
      }
      await runCall(call, at, message.stopReason === "length", batch, resume?.logged.has(call.id) ?? false);
    }
    for (const text of batch.notices) await append({ type: "notice", text }, at);
    return batch.halt ?? (at.step >= limits.maxSteps ? "max_steps" : undefined);
  }

  const overBudget = async () => !!cfg.budget && spentToday(await log.readAll(), cfg.budget.timezone, new Date()) >= cfg.budget.dailyUsd;

  async function end(stop: StopReason, error?: string): Promise<StopReason> {
    await append(error === undefined ? { type: "turn/end", stop } : { type: "turn/end", stop, error }, { turn });
    return stop;
  }

  /**
   * 写一条收到的消息。超长的（比如主人贴了一大段日志）只留开头和结尾进上下文，原文放 fullText：
   * 否则单条消息就能超过压缩阈值，而它又是最新的消息、切不掉，对话线会一直满着。
   */
  async function appendInbox(m: Pending, at: At) {
    const max = limits.compaction.maxMessageChars;
    if (m.text.length <= max) return append({ type: "inbox/received", ...m }, at);
    const seq = log.lastSeq() + 1; // append 是串行的，这就是这条消息的编号
    const half = Math.floor(max / 2);
    const note = `\n\n…（这条消息原文共 ${m.text.length} 字，太长，中间省略了 ${m.text.length - 2 * half} 字；全文用 history_read 读事件 #${seq}，可用 offset 分段）…\n\n`;
    return append({ type: "inbox/received", ...m, text: m.text.slice(0, half) + note + m.text.slice(-half), fullText: m.text }, at);
  }

  const tokensNow = async () => contextTokens(await log.readAll(), log.lastSeq(), toolSpecs);

  /** 记一次模型调用的花费。 */
  const charge = (m: AssistantMessage, at: At) =>
    append({ type: "budget/charged", usd: m.usage.cost.total, inputTokens: m.usage.input, outputTokens: m.usage.output, model: llm.modelId }, at);

  /**
   * 压缩（设计文档 5.2.1），每次调模型前执行。"full"：压不下来，本轮以 context_full 结束；"aborted"：压缩时主人叫停。
   * 第 1 层清理旧工具输出；仍在阈值 80% 以上再写摘要。
   */
  async function maybeCompact(at: At): Promise<"ok" | "full" | "aborted"> {
    const c = limits.compaction;
    const th = threshold(llm, c);
    if ((await tokensNow()) < th) return "ok";
    const all = await log.readAll();
    const seqs = planClear(all, tailStart(all, c.keepTailTokens), c);
    if (seqs.length) await append({ type: "context/cleared", seqs }, at);
    if ((await tokensNow()) < th * 0.8) return "ok";
    // 防死循环：本轮里上次压缩之后还没有过一次成功回复，又满了。只看本轮：下一轮有新消息，可能切出新的分界，要给它机会
    const after = await log.readAll();
    const prev = after.findLast((e) => e.type === "context/compacted");
    if (
      prev?.turn === turn &&
      !after.some((e) => e.seq > prev.seq && e.type === "llm/response" && e.message.stopReason !== "error" && e.message.stopReason !== "aborted")
    )
      return "full";
    const r = await compact(at);
    if (r === "aborted") return "aborted";
    if (r === "nothing") return "full";
    return (await tokensNow()) < th ? "ok" : "full";
  }

  /** 压缩第 2、3 层：交给记忆，然后写摘要检查点。"nothing"：没有可以摘要的内容；"aborted"：主人叫停，不写检查点。 */
  async function compact(at: At): Promise<"done" | "nothing" | "aborted"> {
    const all = await log.readAll();
    const prev = all.findLast((e) => e.type === "context/compacted");
    const prevSummary = prev?.type === "context/compacted" ? prev.summary : undefined;
    const fromSeq = prev?.type === "context/compacted" ? prev.firstKeptSeq : (all[0]?.seq ?? 0);
    const firstKeptSeq = pickCut(all, limits.compaction.keepTailTokens);
    if (firstKeptSeq <= fromSeq) return "nothing";
    const span = { fromSeq, toSeq: firstKeptSeq - 1 };

    if (cfg.beforeCompact) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          cfg.beforeCompact(span),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("记忆钩子超时")), HOOK_TIMEOUT_MS))),
        ]);
      } catch (err) {
        await append({ type: "memory/write", ok: false, ...span, error: errText(err) }, at);
      } finally {
        clearTimeout(timer);
      }
    }

    const tokensBefore = await tokensNow();
    let summary: string | undefined;
    for (let attempt = 0; attempt < 2 && summary === undefined; attempt++) {
      const m = await llm.call(summaryRequest(all, span, prevSummary, cfg.systemPrompt), { signal: ac!.signal });
      await charge(m, at);
      // 叫停时不写兜底记录：兜底会永久顶替真正的摘要，下一次压缩还会在它基础上增量
      if (m.stopReason === "aborted" || ac!.signal.aborted) return "aborted";
      if (m.stopReason === "error" || m.content.some((c) => c.type === "toolCall")) continue;
      const text = assistantText(m);
      if (checkSummary(text, all) === null) summary = text;
    }
    await append(
      {
        type: "context/compacted",
        summary: redact(summary ?? fallbackSummary(all, span, prevSummary)),
        firstKeptSeq,
        tokensBefore,
        model: llm.modelId,
        fallback: summary === undefined,
      },
      at,
    );
    return "done";
  }

  /** 从第 from 步开始转，直到本轮结束。 */
  async function steps(from: number, snap: number): Promise<StopReason> {
    let overflowRetried = false; // 每步最多因"上下文超长"压缩重试一次
    for (let step = from; ; step++) {
      const at = { turn, step };
      if (ac!.signal.aborted) return end("aborted");
      for (const m of steerQ.splice(0)) await appendInbox(m, at);
      if (await overBudget()) return end("budget");
      const fit = await maybeCompact(at);
      if (fit === "aborted" || ac!.signal.aborted) return end("aborted");
      if (fit === "full") return end("context_full");
      const upToSeq = log.lastSeq();
      await append({ type: "llm/request", model: llm.modelId, snapshotSeq: snap, upToSeq }, at);
      const message = await llm.call(projectContext(await log.readAll(), upToSeq, toolSpecs), {
        signal: ac!.signal,
        onDelta: (delta) => emit({ type: "delta", delta }),
      });
      await append({ type: "llm/response", message }, at);
      await charge(message, at);

      if ((message.stopReason === "error" || message.stopReason === "length") && isContextOverflow(message, llm.contextWindow)) {
        if (overflowRetried) return end("context_full");
        if (await overBudget()) return end("budget"); // 压缩要调模型，也要花钱
        const r = await compact(at);
        if (r === "aborted") return end("aborted");
        if (r === "nothing") return end("context_full");
        overflowRetried = true;
        step--; // 压缩后重试同一步
        continue;
      }
      overflowRetried = false;

      if (message.stopReason === "error" || message.stopReason === "aborted") return end(message.stopReason, message.errorMessage);
      if (!message.content.some((c) => c.type === "toolCall")) return end("done");
      const halt = await runBatch(message, at);
      if (halt) return end(halt);
    }
  }

  async function runTurn(first: Pending): Promise<StopReason> {
    turn++;
    await appendInbox(first, { turn });
    await append({ type: "turn/start" }, { turn });
    return steps(1, await snapshotSeq({ turn }));
  }

  /** 进程重启后，把上次没跑完的那一轮接着跑完。 */
  async function resumeTurn(plan: Exclude<ResumePlan, { kind: "clean" }>): Promise<StopReason> {
    const snap = await snapshotSeq({ turn });
    if (plan.kind === "end") return end(plan.stop, plan.error);
    if (plan.kind === "retry-llm") return steps(plan.step, snap);
    if (plan.kind === "continue") return plan.step >= limits.maxSteps ? end("max_steps") : steps(plan.step + 1, snap);
    const inStep = (await log.readAll()).filter((e) => e.turn === plan.turn && e.step === plan.step);
    const res = inStep.findLast((e) => e.type === "llm/response");
    if (res?.type !== "llm/response") throw new Error("resume: llm/response missing");
    const ids = (type: string) => new Set(inStep.flatMap((e) => (e.type === type && "callId" in e && typeof e.callId === "string" ? [e.callId] : [])));
    const at = { turn, step: plan.step };
    // 这一批里已经叫停过（中断或打转）：剩下没开始的调用照样不执行
    const texts = inStep.flatMap((e) => (e.type === "tool/result" ? e.content.map((c) => (c.type === "text" ? c.text : "")) : []));
    const prior: StopReason | undefined = texts.includes(ABORTED_TEXT)
      ? "aborted"
      : texts.some((t) => t === STOPPED_TEXT || t.includes(LOOP_MARK))
        ? "loop_detected"
        : undefined;
    const resumeState = { done: ids("tool/result"), interrupted: new Set(plan.interrupted), logged: ids("tool/call") };
    const halt = await runBatch(res.message, at, prior ? { ...resumeState, halt: prior } : resumeState);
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
    // 叫停之后才发来的消息，本身就是"下一次 send"：接着处理，不让它干等到再来一条
    const again = sentAfterAbort && steerQ.length + followQ.length > 0;
    abortRequested = sentAfterAbort = false;
    if (again) {
      running = drain();
      return;
    }
    running = undefined;
    emit({ type: "idle" });
  }

  const plan = planResume(await log.readAll(), (name) => toolMap.get(name)?.idempotent ?? false);
  if (plan.kind !== "clean") running = drain(plan);

  return {
    async send(text, opts = {}) {
      const m: Pending = { text, source: opts.source ?? "owner", mode: opts.mode ?? "steer", external: opts.external ?? false };
      (m.mode === "steer" ? steerQ : followQ).push(m);
      if (running && abortRequested) sentAfterAbort = true;
      running ??= drain();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort() {
      if (running) abortRequested = true;
      ac?.abort();
    },
    async whenIdle() {
      while (running) await running;
      return lastStop;
    },
  };
}
