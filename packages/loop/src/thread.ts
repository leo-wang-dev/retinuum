import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import type { EventBody, EventLog, HarnessEvent, InboxSource, LlmClient, LlmDelta, StopReason } from "@retinuum/core";
import { defaultLimits, repeatCount, spentToday, type BudgetSource, type Limits } from "./gates.ts";
import { projectContext } from "./project.ts";
import type { ToolDefinition, ToolOutput } from "./tool.ts";

export interface ThreadConfig {
  log: EventLog;
  llm: LlmClient;
  tools: ToolDefinition[];
  systemPrompt: string;
  cwd: string;
  limits?: Partial<Limits>;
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
  const limits: Limits = { ...defaultLimits, ...cfg.limits };
  const toolMap = new Map(cfg.tools.map((t) => [t.tool.name, t]));
  const toolSpecs = cfg.tools.map((t) => t.tool);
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

  /** 先校验（无副作用），再写 tool/call；真要执行时写 tool/started；最后写 tool/result。没执行的调用不会有 started。 */
  async function runCall(call: ToolCall, at: At, truncated: boolean, batch: Batch) {
    const def = toolMap.get(call.name);
    let parsedArgs: unknown;
    let rejected: ToolOutput | undefined;
    const repeats = repeatCount(await log.readAll(), call.name, call.arguments) + 1;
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
    await append({ type: "tool/call", callId: call.id, name: call.name, args: call.arguments, parsedArgs }, at);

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

  async function runTurn(first: Pending): Promise<StopReason> {
    turn++;
    await append({ type: "inbox/received", ...first }, { turn });
    await append({ type: "turn/start" }, { turn });
    const snap = await snapshotSeq({ turn });

    for (let step = 1; ; step++) {
      const at = { turn, step };
      if (ac!.signal.aborted) return end("aborted");
      for (const m of steerQ.splice(0)) await append({ type: "inbox/received", ...m }, at);
      if (cfg.budget && spentToday(await log.readAll(), cfg.budget.timezone, new Date()) >= cfg.budget.dailyUsd) return end("budget");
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
      const calls = message.content.filter((c): c is ToolCall => c.type === "toolCall");
      if (calls.length === 0) return end("done");

      const batch: Batch = { notices: [] };
      for (const call of calls) await runCall(call, at, message.stopReason === "length", batch);
      for (const text of batch.notices) await append({ type: "notice", text }, at);
      if (batch.halt) return end(batch.halt);
      if (step >= limits.maxSteps) return end("max_steps");
    }

    async function end(stop: StopReason, error?: string): Promise<StopReason> {
      await append(error === undefined ? { type: "turn/end", stop } : { type: "turn/end", stop, error }, { turn });
      return stop;
    }
  }

  async function drain() {
    for (let next = steerQ.shift() ?? followQ.shift(); next; next = steerQ.shift() ?? followQ.shift()) {
      ac = new AbortController();
      try {
        lastStop = await runTurn(next);
      } catch (err) {
        lastStop = "error";
        await append({ type: "turn/end", stop: "error", error: errText(err) }, { turn }).catch(() => {});
      }
      if (lastStop === "aborted") break; // 主人叫停：排队的留着，等下一次 send
    }
    ac = undefined;
    running = undefined;
    emit({ type: "idle" });
  }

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
