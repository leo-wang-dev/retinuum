import type { AssistantMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ProcessInfo } from "./process.ts";

/** 信任域：内核据此过滤记忆、历史、工具和凭证。 */
export type TrustDomain = { kind: "owner" | "group" | "visitor" | "persona"; id: string };

/** 一条对话线的身份：哪个分身、哪段对话、属于哪个信任域。 */
export type ThreadKey = { persona: string; thread: string; trust: TrustDomain };

export type StopReason = "done" | "budget" | "max_steps" | "loop_detected" | "error" | "aborted" | "context_full";

export type ApprovalChoice = "once" | "always" | "deny" | "expired" | "aborted";

/** channel：渠道里不是主人的人说的（群成员、访客）。主人从渠道说的话还是 owner。 */
export type InboxSource = "owner" | "schedule" | "event" | "persona" | "approval" | "channel";

export type EventBody =
  /** 一件到达收件箱：先落盘再处理。不属于任何一轮，不进上下文；msgId 是渠道的消息编号，用来去重。 */
  | { type: "inbox/queued"; source: InboxSource; text: string; external: boolean; mode: "steer" | "followUp"; msgId?: string }
  /**
   * 一件进入上下文。queuedSeq 指回它的 inbox/queued。
   * text 是进上下文的版本；消息太长时被截断，原文在 inbox/queued 里（早期日志放在 fullText），用 history_read 取回。
   */
  | { type: "inbox/received"; source: InboxSource; text: string; fullText?: string; external: boolean; mode: "steer" | "followUp"; queuedSeq?: number }
  /** 冻结的提示前缀；只在变化时写一条。timezone：投影时给收到的消息标时间用（记在日志里，换机器、换时区设置都能逐字还原）。 */
  | { type: "context/snapshot"; systemPrompt: string; toolNames: string[]; timezone?: string }
  | { type: "turn/start" }
  | { type: "turn/end"; stop: StopReason; error?: string }
  | { type: "llm/request"; model: string; snapshotSeq: number; upToSeq: number }
  | { type: "llm/response"; message: AssistantMessage }
  /** args：模型给的原文；parsedArgs：校验并转换后实际用于执行的参数（未执行的调用没有）。 */
  | { type: "tool/call"; callId: string; name: string; args: unknown; parsedArgs?: unknown }
  | { type: "tool/started"; callId: string }
  /** 工具起了一个独立进程组（bash）：续跑时据此清理残留。 */
  | ({ type: "tool/process"; callId: string } & ProcessInfo)
  /** external：内容来自外部（网页、陌生来信，或历史工具取回的这类内容），它留在上下文里期间，对外动作要先问主人。 */
  | { type: "tool/result"; callId: string; name: string; content: (TextContent | ImageContent)[]; isError: boolean; external?: boolean }
  | { type: "budget/charged"; usd: number; inputTokens: number; outputTokens: number; model: string }
  /** 系统注入给模型的话，例如打转提示。 */
  | { type: "notice"; text: string }
  /** 一个工具调用要主人确认。expiresAt 之前没人回应按拒绝。 */
  | { type: "approval/requested"; callId: string; name: string; args: unknown; reason: string; expiresAt: string }
  /** 主人的回答（或过期、被叫停）。always：以后一模一样的调用不再问。 */
  | { type: "approval/answered"; callId: string; requestSeq: number; choice: ApprovalChoice }
  /** 压缩第 1 层：这些 tool/result 在之后的投影里换成占位文本（日志本身不改）。 */
  | { type: "context/cleared"; seqs: number[] }
  /** 压缩第 3 层：之后的投影 = 前缀 → 摘要 → firstKeptSeq 起的原文。 */
  | { type: "context/compacted"; summary: string; firstKeptSeq: number; tokensBefore: number; model: string; fallback: boolean }
  /** 占位：后续块细化。 */
  | {
      type:
        | "policy/decision"
        | "memory/read";
      [k: string]: unknown;
    };

export type HarnessEvent = EventBody & ThreadKey & { seq: number; ts: string; turn?: number; step?: number };

/** 一条线的工作目录：<workRoot>/<分身>/<线>/。线的 id 来自外面（群名等），每段转义，`..`、`/` 出不了 workRoot。 */
export function threadWorkDir(workRoot: string, key: ThreadKey): string {
  const seg = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, (c) => "%" + c.charCodeAt(0).toString(16));
  return `${workRoot}/${seg(key.persona)}/${seg(key.thread)}`;
}
