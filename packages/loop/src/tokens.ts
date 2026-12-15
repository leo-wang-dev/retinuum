import type { Message, Tool } from "@earendil-works/pi-ai";
import type { HarnessEvent } from "@retinuum/core";
import { projectContext } from "./project.ts";

/** 中日韩文字和全角标点：大约一字一个 token。 */
const CJK = /[　-〿぀-ヿ㐀-䶿一-鿿가-힯＀-￯]/g;
const IMAGE_TOKENS = 1200;

/** CJK 每字 1，其余每 4 个字符 1，向上取整。 */
export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

function messageTokens(m: Message): number {
  if (typeof m.content === "string") return estimateTokens(m.content);
  let n = 0;
  for (const c of m.content) {
    if (c.type === "text") n += estimateTokens(c.text);
    else if (c.type === "thinking") n += estimateTokens(c.thinking);
    else if (c.type === "toolCall") n += estimateTokens(c.name + JSON.stringify(c.arguments));
    else if (c.type === "image") n += IMAGE_TOKENS;
  }
  return n;
}

/**
 * 这一刻发出去的上下文约有多少 token：
 * 最近一条成功回复的真实用量 + 之后新增内容的估算；没有回复、或回复之后发生过清理/压缩（用量已过时），就整体估算。
 */
export function contextTokens(events: HarnessEvent[], upToSeq: number, tools: Tool[]): number {
  const upTo = events.filter((e) => e.seq <= upToSeq);
  const i = upTo.findLastIndex((e) => e.type === "llm/response" && e.message.stopReason !== "error" && e.message.stopReason !== "aborted");
  const stale = i >= 0 && upTo.slice(i + 1).some((e) => e.type === "context/cleared" || e.type === "context/compacted");
  if (i >= 0 && !stale) {
    const r = upTo[i]!;
    if (r.type !== "llm/response") throw new Error("unreachable");
    const u = r.message.usage;
    // 回复之后的事件单独投影（不带前缀），只估算新增的消息
    const newer = projectContext(upTo.slice(i + 1), upToSeq, []).messages;
    return u.input + u.cacheRead + u.cacheWrite + u.output + newer.reduce((n, m) => n + messageTokens(m), 0);
  }
  const ctx = projectContext(upTo, upToSeq, tools);
  return (
    estimateTokens(ctx.systemPrompt ?? "") +
    (tools.length ? estimateTokens(JSON.stringify(tools)) : 0) +
    ctx.messages.reduce((n, m) => n + messageTokens(m), 0)
  );
}
