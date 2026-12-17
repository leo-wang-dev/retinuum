import { isContextOverflow, validateToolArguments, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { reapOrphan, type ApprovalChoice, type EventBody, type EventLog, type HarnessEvent, type InboxSource, type LlmClient, type LlmDelta, type StopReason } from "@retinuum/core";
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
import { historyReadTool, historySearchTool } from "./history.ts";
import { contextTokens } from "./tokens.ts";
import { defaultLimits, repeatCount, spentToday, type BudgetSource, type Limits } from "./gates.ts";
import { projectContext } from "./project.ts";
import { INTERRUPTED_TEXT, KILLED_NOTE, lastTurn, planResume, type ResumePlan } from "./resume.ts";
import type { ToolDefinition, ToolOutput } from "./tool.ts";
import { approvalKey, decide, wrapExternal, type Guard, type Profile } from "./policy.ts";

export interface ThreadConfig {
  log: EventLog;
  llm: LlmClient;
  tools: ToolDefinition[];
  /** 函数形式每轮开始时取一次（例如常驻的记忆目录）；文字没变就复用原快照，不破坏提示词缓存。 */
  systemPrompt: string | (() => string);
  cwd: string;
  limits?: Partial<Omit<Limits, "compaction">> & { compaction?: Partial<CompactionLimits> };
  budget?: BudgetSource;
  /** 写摘要前，把即将被摘要的那一段交给记忆模块（如 claude-mem）。超时或出错只记日志，不阻塞压缩。 */
  beforeCompact?: (span: { fromSeq: number; toSeq: number }) => Promise<void>;
  inbox?: Partial<InboxLimits>;
  /** 权限档案；不填 = 所有工具、不额外问（内核硬规则照样生效）。 */
  profile?: Profile;
  guards?: Guard[];
  /** 审批等多久：主人在场的一轮（有主人的消息）5 分钟，后台 30 分钟。 */
  approval?: { ownerTimeoutMs?: number; backgroundTimeoutMs?: number };
}

const DEFAULT_TOOL_TIMEOUT_MS = 10 * 60_000;

export interface InboxLimits {
  /** 空闲时来了一件，等这么久没有新的再开一轮（每来一件重新计时）。 */
  debounceMs: number;
  /** 合并窗口最多等这么久。 */
  maxWaitMs: number;
  /** 一轮最多取这么多件，剩下的下一轮。 */
  maxPerTurn: number;
}
export const defaultInbox: InboxLimits = { debounceMs: 500, maxWaitMs: 2_000, maxPerTurn: 20 };

/** 优先级：数字小的先处理。 */
const PRIORITY: Record<InboxSource, number> = { owner: 0, approval: 1, delegate: 2, persona: 2, event: 3, schedule: 4 };

const HOOK_TIMEOUT_MS = 10_000;

export type ThreadEvent =
  | { type: "delta"; delta: LlmDelta } // 只推送，不落盘
  | { type: "logged"; event: HarnessEvent } // 每条事件落盘之后推送
  | { type: "idle" };

/** msgId：渠道的消息编号，同一编号只处理一次（重复投递时丢掉）。 */
export type SendOptions = { source?: InboxSource; mode?: "steer" | "followUp"; external?: boolean; msgId?: string };

export interface ThreadRunner {
  /** 投一件进收件箱：落盘后返回。重复投递（msgId 见过）返回 false。 */
  send(text: string, opts?: SendOptions): Promise<boolean>;
  subscribe(fn: (e: ThreadEvent) => void): () => void;
  /** 只停当前这一轮：掐断模型流、杀掉运行中的工具；排队的消息留到下次 send 再处理。 */
  abort(): void;
  /** 回答一个审批请求（callId 来自 approval/requested）；没有在等的请求返回 false。 */
  answer(requestSeq: number, choice: "once" | "always" | "deny"): boolean;
  /** 等到循环停下；返回最近一轮的停止原因。 */
  whenIdle(): Promise<StopReason | undefined>;
}

/** 排队中的件；queuedSeq 是它的 inbox/queued 事件。 */
type Pending = { text: string; source: InboxSource; mode: "steer" | "followUp"; external: boolean; queuedSeq: number };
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
  // history_read / history_search 总是在：清理和摘要的占位文本都指望它们取回原文
  const builtins = [historyReadTool(log), historySearchTool(log)] as ToolDefinition[];
  const tools = [...cfg.tools, ...builtins.filter((b) => !cfg.tools.some((t) => t.tool.name === b.tool.name))];
  const toolMap = new Map(tools.map((t) => [t.tool.name, t]));
  const toolSpecs = tools.map((t) => t.tool);
  const listeners = new Set<(e: ThreadEvent) => void>();
  const inboxLimits: InboxLimits = { ...defaultInbox, ...cfg.inbox };
  // 排队中的件。主人的插话在下次调模型前进上下文；其余的等下一轮
  const pending: Pending[] = [];
  let firstPendingAt = 0; // 合并窗口：这批第一件和最近一件到达的时间
  let lastPendingAt = 0;
  let wakeSettle: (() => void) | undefined; // 叫停时提前结束合并窗口
  const waiters = new Map<number, (c: ApprovalChoice) => void>(); // 正在等主人回答的审批，按请求事件编号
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

  /** 当前生效的系统提示词：日志里最近一条快照的（摘要请求用它，和正在用的前缀一致）。 */
  function activePrompt(all: HarnessEvent[]): string {
    const snap = all.findLast((e) => e.type === "context/snapshot");
    if (snap?.type === "context/snapshot") return snap.systemPrompt;
    return typeof cfg.systemPrompt === "function" ? cfg.systemPrompt() : cfg.systemPrompt;
  }

  /** 冻结的前缀：和日志里最近一条 snapshot 相同就复用，变了才写新的。 */
  async function snapshotSeq(at: At): Promise<number> {
    const toolNames = toolSpecs.map((t) => t.name);
    const systemPrompt = typeof cfg.systemPrompt === "function" ? cfg.systemPrompt() : cfg.systemPrompt;
    const last = (await log.readAll()).findLast((e) => e.type === "context/snapshot");
    if (
      last?.type === "context/snapshot" &&
      last.systemPrompt === systemPrompt &&
      JSON.stringify(last.toolNames) === JSON.stringify(toolNames)
    )
      return last.seq;
    return (await append({ type: "context/snapshot", systemPrompt, toolNames }, at)).seq;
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
    if (!rejected) {
      const verdict = await permit(call, def!, parsedArgs, at);
      if (verdict === "aborted") {
        batch.halt = "aborted";
        rejected = fail(ABORTED_TEXT);
      } else if (verdict !== "ok") rejected = fail(verdict);
    }

    if (repeats === limits.repeatWarn)
      batch.notices.push(`你已连续 ${repeats} 次用相同参数调用 ${call.name}，重复调用不会得到不同结果。换个思路，或停下来说明卡在哪里。`);
    let out: ToolOutput;
    if (rejected) {
      out = rejected;
    } else {
      await append({ type: "tool/started", callId: call.id }, at);
      const ms = def!.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
      const timeout = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        // 超时：通知工具停下（signal），同时不再等它（race），有的工具不理 signal
        out = await Promise.race([
          def!.execute(parsedArgs, {
            cwd: cfg.cwd,
            signal: AbortSignal.any([ac!.signal, timeout.signal]),
            key: log.key,
            ...(cfg.profile?.domains ? { domains: cfg.profile.domains } : {}),
            tainted: contextTainted(await log.readAll()),
            onProcess: async (p) => void (await append({ type: "tool/process", callId: call.id, ...p }, at)),
          }),
          new Promise<ToolOutput>((_, reject) => {
            timer = setTimeout(() => {
              timeout.abort();
              reject(new Error(`执行超过 ${Math.round(ms / 1000)} 秒，超时停止`));
            }, ms);
          }),
        ]);
      } catch (err) {
        out = fail(errText(err));
      } finally {
        clearTimeout(timer);
      }
      // 外部内容（网页、搜索结果）包起来；它留在上下文里期间，对外动作要先问主人
      if (def!.external && !out.isError)
        out = { ...out, external: true, content: out.content.map((c) => (c.type === "text" ? { ...c, text: wrapExternal(c.text, call.name) } : c)) };
    }
    await append({ type: "tool/result", callId: call.id, name: call.name, content: out.content, isError: out.isError ?? false, ...(out.external ? { external: true } : {}) }, at);
  }

  /**
   * 权限和审批（设计文档 5.5）：返回 "ok" 可以执行；"aborted" 主人叫停；其余是给模型看的拒绝理由。
   * 续跑时这个调用已经有回答就直接用；只有请求没有回答就重新问，绝不在没人批准时执行。
   */
  async function permit(call: ToolCall, def: ToolDefinition, args: unknown, at: At): Promise<"ok" | "aborted" | string> {
    const events = await log.readAll();
    const key = approvalKey(call.name, args);
    // 审批按请求事件的编号配对：模型给的调用编号会重复（call_0），不能用来认
    const keyOfRequest = new Map<number, string>();
    const always = new Set<string>();
    for (const e of events) {
      if (e.type === "approval/requested") keyOfRequest.set(e.seq, approvalKey(e.name, e.args));
      if (e.type === "approval/answered" && e.choice === "always") always.add(keyOfRequest.get(e.requestSeq) ?? "");
    }
    const d = decide(cfg.profile ?? { tools: ["*"] }, cfg.guards ?? [], {
      name: call.name,
      args,
      def,
      tainted: contextTainted(events),
      alwaysAllowed: always.has(key),
      cwd: cfg.cwd,
    });
    if (d.kind === "allow") return "ok";
    if (d.kind === "deny") return `没有执行：${d.reason}`;

    // 续跑：同一轮同一步里，这个调用（编号和参数都相同）已经批准、还没开始执行，就用那次的回答
    const prior = events.findLast((e) => e.type === "approval/answered" && e.turn === turn && e.step === at.step && e.callId === call.id);
    if (prior?.type === "approval/answered" && (prior.choice === "once" || prior.choice === "always") && keyOfRequest.get(prior.requestSeq) === key) return "ok";

    const ownerHere = events.some((e) => e.turn === turn && e.type === "inbox/received" && e.source === "owner");
    const ms = ownerHere ? (cfg.approval?.ownerTimeoutMs ?? 5 * 60_000) : (cfg.approval?.backgroundTimeoutMs ?? 30 * 60_000);
    const signal = ac!.signal;
    // 先落盘拿到请求编号、挂好等待，再通知订阅者：订阅者看到请求立刻回答也接得住
    const req = await log.append({ type: "approval/requested", callId: call.id, name: call.name, args, reason: d.reason, expiresAt: new Date(Date.now() + ms).toISOString() }, at);
    const answer = new Promise<ApprovalChoice>((resolve) => {
      const timer = setTimeout(() => done("expired"), ms);
      const onAbort = () => done("aborted");
      function done(c: ApprovalChoice) {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        waiters.delete(req.seq);
        resolve(c);
      }
      if (signal.aborted) return done("aborted");
      signal.addEventListener("abort", onAbort);
      waiters.set(req.seq, done);
    });
    emit({ type: "logged", event: req });
    const choice = await answer;
    await append({ type: "approval/answered", callId: call.id, requestSeq: req.seq, choice }, at);
    if (choice === "once" || choice === "always") return "ok";
    if (choice === "aborted") return "aborted";
    if (choice === "expired") return `没有执行：等了 ${Math.round(ms / 60_000)} 分钟没人回应，按拒绝处理（${d.reason}）`;
    return `主人拒绝了，没有执行（${d.reason}）`;
  }

  /**
   * 本轮读过外部内容吗（网页、陌生来信，或历史工具取回的这类内容）？
   * 只管当前这一轮（主人 12-16 定，和 OpenClaw 一样）：下一轮重新算。
   * 已知代价：网页里"下一轮再做某事"的话，下一轮不会被拦，见 block3-decisions.md。
   */
  function contextTainted(events: HarnessEvent[]): boolean {
    return events.some(
      (e) =>
        e.turn === turn &&
        ((e.type === "inbox/received" && e.external) || (e.type === "tool/result" && !e.isError && (e.external || toolMap.get(e.name)?.external === true))),
    );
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

  const overBudget = async () => {
    const b = cfg.budget;
    if (!b) return false;
    const spent = b.spentToday ? await b.spentToday() : spentToday(await log.readAll(), b.timezone, new Date());
    return spent >= b.dailyUsd;
  };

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
    const { source, mode, external, queuedSeq } = m;
    // 外部来的件（陌生来信等）包起来，并让本轮沾染
    const text = external ? wrapExternal(m.text, source) : m.text;
    if (text.length <= max) return append({ type: "inbox/received", source, text, external, mode, queuedSeq }, at);
    // 原文已经在它的 inbox/queued 里，不再存一份
    const half = Math.floor(max / 2);
    const note = `\n\n…（这条消息原文共 ${text.length} 字，太长，中间省略了 ${text.length - 2 * half} 字；全文用 history_read 读事件 #${queuedSeq}，可用 offset 分段）…\n\n`;
    return append({ type: "inbox/received", source, text: text.slice(0, half) + note + text.slice(-half), external, mode, queuedSeq }, at);
  }

  /** 本步要插进上下文的：主人的插话。 */
  const takeSteer = () => take((m) => m.source === "owner" && m.mode === "steer");
  /** 新一轮要处理的：按优先级（同级按到达顺序），最多 maxPerTurn 件。 */
  function takeBatch(allow: (m: Pending) => boolean = () => true): Pending[] {
    const order = pending.filter(allow).sort((a, b) => PRIORITY[a.source] - PRIORITY[b.source] || a.queuedSeq - b.queuedSeq);
    const chosen = new Set(order.slice(0, inboxLimits.maxPerTurn));
    return take((m) => chosen.has(m)).sort((a, b) => PRIORITY[a.source] - PRIORITY[b.source] || a.queuedSeq - b.queuedSeq);
  }
  function take(pick: (m: Pending) => boolean): Pending[] {
    const out = pending.filter(pick);
    for (const m of out) pending.splice(pending.indexOf(m), 1);
    return out;
  }

  /** 合并窗口：等到 debounceMs 内没有新件，或从第一件起已等满 maxWaitMs；主人叫停就不等了。 */
  async function settle() {
    const { debounceMs, maxWaitMs } = inboxLimits;
    while (!abortRequested) {
      const wait = Math.min(lastPendingAt + debounceMs, firstPendingAt + maxWaitMs) - Date.now();
      if (wait <= 0) return;
      await new Promise<void>((r) => {
        wakeSettle = r;
        setTimeout(r, wait);
      });
      wakeSettle = undefined;
    }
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
      const m = await llm.call(summaryRequest(all, span, prevSummary, activePrompt(all)), { signal: ac!.signal });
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
      for (const m of takeSteer()) await appendInbox(m, at);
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

  async function runTurn(batch: Pending[]): Promise<StopReason> {
    turn++;
    for (let i = 0; i < batch.length; i++) {
      try {
        await appendInbox(batch[i]!, { turn });
      } catch (err) {
        pending.unshift(...batch.slice(i)); // 没写进去的放回队列，下次再处理
        throw err;
      }
    }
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
    let stop = resume ? await guarded(() => resumeTurn(resume)) : await settle().then(() => undefined);
    for (;;) {
      // 主人叫停（在一轮里、两轮之间或合并窗口里）：主人的件留着等下一次 send；定时、事件等照常处理
      const halted = stop === "aborted" || abortRequested;
      const batch = takeBatch(halted ? (m) => m.source !== "owner" : undefined);
      if (batch.length === 0) break;
      stop = await guarded(() => runTurn(batch));
    }
    ac = undefined;
    // 叫停之后才发来的消息，本身就是"下一次 send"：接着处理，不让它干等到再来一条
    const again = sentAfterAbort && pending.length > 0;
    abortRequested = sentAfterAbort = false;
    if (again) {
      running = drain();
      return;
    }
    running = undefined;
    emit({ type: "idle" });
  }

  // 收件箱的状态从日志里恢复：见过的消息编号；到了但没处理的件放回队列
  const startEvents = await log.readAll();
  const seenMsgIds = new Set<string>();
  const handled = new Set<number>();
  for (const e of startEvents) {
    if (e.type === "inbox/queued" && e.msgId !== undefined) seenMsgIds.add(e.msgId);
    if (e.type === "inbox/received" && e.queuedSeq !== undefined) handled.add(e.queuedSeq);
  }
  for (const e of startEvents)
    if (e.type === "inbox/queued" && !handled.has(e.seq))
      pending.push({ text: e.text, source: e.source, mode: e.mode, external: e.external, queuedSeq: e.seq });

  const plan = planResume(startEvents, (name) => toolMap.get(name)?.idempotent ?? false);
  if (plan.kind !== "clean") running = drain(plan);
  else if (pending.length > 0) running = drain();

  return {
    async send(text, opts = {}) {
      const { msgId } = opts;
      if (msgId !== undefined) {
        if (seenMsgIds.has(msgId)) return false;
        seenMsgIds.add(msgId); // 落盘前就记上：同一编号并发投两次也只收一次
      }
      const source = opts.source ?? "owner";
      const mode = opts.mode ?? "steer";
      const external = opts.external ?? false;
      let q: HarnessEvent;
      try {
        // 不属于任何一轮：不带 turn
        q = await log.append({ type: "inbox/queued", source, text, external, mode, ...(msgId === undefined ? {} : { msgId }) });
      } catch (err) {
        if (msgId !== undefined) seenMsgIds.delete(msgId); // 没落盘就不算收到过，重投时要能进来
        throw err;
      }
      emit({ type: "logged", event: q });
      const now = Date.now();
      if (!running) firstPendingAt = now; // 合并窗口从空闲时来的第一件起算
      lastPendingAt = now;
      pending.push({ text, source, mode, external, queuedSeq: q.seq });
      if (running && abortRequested) sentAfterAbort = true;
      running ??= drain();
      return true;
    },
    answer(requestSeq, choice) {
      const w = waiters.get(requestSeq);
      if (!w) return false;
      w(choice);
      return true;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort() {
      if (running) abortRequested = true;
      ac?.abort();
      wakeSettle?.();
    },
    async whenIdle() {
      while (running) await running;
      return lastStop;
    },
  };
}
