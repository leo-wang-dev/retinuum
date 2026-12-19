import type { ToolCall } from "@earendil-works/pi-ai";
import type { HarnessEvent, StopReason } from "@retinuum/core";

export const INTERRUPTED_TEXT = "助理进程重启，这个调用被中断，结果未知：命令可能执行了一部分，原输出已丢失。";
/** 续跑时杀掉了残留的进程组，追加在中断提示后面。 */
export const KILLED_NOTE = (pgid: number) => `（它当时还在运行的进程组 ${pgid} 已被终止。）`;

export type ResumePlan =
  | { kind: "clean" } // 最后一轮已经 turn/end（或日志为空）
  | { kind: "retry-llm"; turn: number; step: number } // 这一步没有 llm/response：重发这一步
  | { kind: "tools"; turn: number; step: number; rerun: string[]; interrupted: string[]; notStarted: string[] } // 按 callId 分三类
  | { kind: "continue"; turn: number; step: number } // 第 step 步完整（0 = 还没发过请求），本轮没结束：从下一步继续
  | { kind: "end"; turn: number; stop: StopReason; error?: string }; // 最后的回复已经决定了结局，只差 turn/end

/** 日志里最大的轮次号（没有轮次为 0）。不用 Math.max(...展开)：事件多到十几万条会爆栈。 */
export function lastTurn(events: HarnessEvent[]): number {
  let n = 0;
  for (const e of events) if ((e.turn ?? 0) > n) n = e.turn!;
  return n;
}

/** 只看最后一个没有 turn/end 的轮次，判断进程被杀时停在哪里。 */
export function planResume(events: HarnessEvent[], isIdempotent: (toolName: string, args: unknown) => boolean): ResumePlan {
  const turn = lastTurn(events);
  if (turn === 0) return { kind: "clean" };
  const inTurn = events.filter((e) => e.turn === turn);
  if (inTurn.some((e) => e.type === "turn/end")) return { kind: "clean" };

  let step = 0;
  for (const e of inTurn) if ((e.step ?? 0) > step) step = e.step!;
  if (step === 0) return { kind: "continue", turn, step: 0 };
  const inStep = inTurn.filter((e) => e.step === step);
  const res = inStep.findLast((e) => e.type === "llm/response");
  if (res?.type !== "llm/response") return { kind: "retry-llm", turn, step };

  const { message } = res;
  if (message.stopReason === "error" || message.stopReason === "aborted")
    return message.errorMessage === undefined
      ? { kind: "end", turn, stop: message.stopReason }
      : { kind: "end", turn, stop: message.stopReason, error: message.errorMessage };
  const calls = message.content.filter((c): c is ToolCall => c.type === "toolCall");
  if (calls.length === 0) return { kind: "end", turn, stop: "done" };

  const has = (type: string, id: string) => inStep.some((e) => e.type === type && "callId" in e && e.callId === id);
  const plan = { kind: "tools" as const, turn, step, rerun: [] as string[], interrupted: [] as string[], notStarted: [] as string[] };
  for (const c of calls) {
    if (has("tool/result", c.id)) continue;
    if (!has("tool/started", c.id)) plan.notStarted.push(c.id);
    else (isIdempotent(c.name, c.arguments) ? plan.rerun : plan.interrupted).push(c.id);
  }
  if (plan.rerun.length + plan.interrupted.length + plan.notStarted.length === 0) return { kind: "continue", turn, step };
  return plan;
}
