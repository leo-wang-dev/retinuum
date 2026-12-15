import type { Context, Message, Tool } from "@earendil-works/pi-ai";
import type { HarnessEvent } from "@retinuum/core";

/** 被清理的旧工具输出在上下文里的样子；原文仍在日志里。 */
export const clearedPlaceholder = (seq: number) => `[旧工具输出已清除，原文见事件 #${seq}，需要时用 history_read 取回]`;

/**
 * 从日志投影出发给模型的上下文：只看 seq ≤ upToSeq 的事件。
 * 系统提示取范围内最近一条 context/snapshot；消息的 timestamp 由事件 ts 得出，保证每次投影逐字一致。
 */
export function projectContext(events: HarnessEvent[], upToSeq: number, tools: Tool[]): Context {
  const cleared = new Set<number>();
  for (const e of events) if (e.seq <= upToSeq && e.type === "context/cleared") e.seqs.forEach((s) => cleared.add(s));
  let systemPrompt: string | undefined;
  const messages: Message[] = [];
  for (const e of events) {
    if (e.seq > upToSeq) break;
    const timestamp = Date.parse(e.ts);
    switch (e.type) {
      case "context/snapshot":
        systemPrompt = e.systemPrompt;
        break;
      case "inbox/received":
        messages.push({ role: "user", content: e.text, timestamp });
        break;
      case "notice":
        messages.push({ role: "user", content: `[系统提示] ${e.text}`, timestamp });
        break;
      case "llm/response":
        // 失败的回复（出错/中断）留在日志里供排查，但不进上下文
        if (e.message.stopReason !== "error" && e.message.stopReason !== "aborted") messages.push(e.message);
        break;
      case "tool/result":
        messages.push({
          role: "toolResult",
          toolCallId: e.callId,
          toolName: e.name,
          content: cleared.has(e.seq) ? [{ type: "text", text: clearedPlaceholder(e.seq) }] : e.content,
          isError: e.isError,
          timestamp,
        });
        break;
    }
  }
  return { systemPrompt, messages, tools };
}

/** 还原日志里某次 llm/request 当时发给模型的上下文。 */
export function rebuildRequest(events: HarnessEvent[], requestSeq: number, tools: Tool[]): Context {
  const req = events.find((e) => e.seq === requestSeq);
  if (req?.type !== "llm/request") throw new Error(`seq ${requestSeq} is not an llm/request`);
  return projectContext(events, req.upToSeq, tools);
}
