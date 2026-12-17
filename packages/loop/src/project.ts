import type { Context, Message, Tool } from "@earendil-works/pi-ai";
import type { HarnessEvent } from "@retinuum/core";
import { estimateTokens } from "./estimate.ts";

/** 被清理的旧工具输出在上下文里的样子；原文仍在日志里。 */
export const clearedPlaceholder = (seq: number) => `[旧工具输出已清除，原文见事件 #${seq}，需要时用 history_read 取回]`;

/**
 * 收到的消息前面标上收到的时间（参照 OpenClaw 的消息信封）：模型据此知道"现在"和"隔了多久"。
 * 时区取日志里快照记的那个；格式自己拼（只取 Intl 的数字），不依赖本机时区和本地化文字，每次投影逐字一致。
 */
export function stamp(ts: string, timezone: string): string {
  const d = new Date(ts);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  const off = Math.round((local - Math.floor(d.getTime() / 60_000) * 60_000) / 60_000);
  const hm = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
  const week = "日一二三四五六"[new Date(local).getUTCDay()];
  return `[${p.year}-${p.month}-${p.day} 周${week} ${p.hour}:${p.minute} ${off < 0 ? "-" : "+"}${hm(Math.abs(off))}]`;
}

export const SUMMARY_PREFIX = "以下是之前对话的摘要，仅作参考，只回应最新的消息。需要细节用 history_read 按编号取原文。";
const OWNER_QUOTE_TOKENS = 20_000;

/** 摘要消息：前言 + 摘要 + 代码附上的主人原话（分界之前的全部，超出上限时保留最新的）。 */
function summaryMessage(c: Extract<HarnessEvent, { type: "context/compacted" }>, events: HarnessEvent[]): string {
  const quotes: string[] = [];
  let tokens = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.seq >= c.firstKeptSeq || e.type !== "inbox/received" || e.source !== "owner") continue;
    tokens += estimateTokens(e.text);
    if (tokens > OWNER_QUOTE_TOKENS) break;
    quotes.unshift(`[#${e.seq}] ${e.text}`);
  }
  const parts = [SUMMARY_PREFIX, c.summary];
  if (quotes.length) parts.push(`## 主人原话（系统原文附上，按时间顺序）\n${quotes.join("\n")}`);
  return parts.join("\n\n");
}

/**
 * 从日志投影出发给模型的上下文：只看 seq ≤ upToSeq 的事件。
 * 系统提示取范围内最近一条 context/snapshot；消息的 timestamp 由事件 ts 得出，保证每次投影逐字一致。
 */
export function projectContext(events: HarnessEvent[], upToSeq: number, tools: Tool[]): Context {
  const cleared = new Set<number>();
  for (const e of events) if (e.seq <= upToSeq && e.type === "context/cleared") e.seqs.forEach((s) => cleared.add(s));
  // 最近一次摘要检查点：它之前的消息由摘要代替
  const comp = events.findLast((e) => e.seq <= upToSeq && e.type === "context/compacted");
  let systemPrompt: string | undefined;
  // 整段投影用同一个时区：范围内最近一条快照记的（收到的消息先于本轮的快照落盘，所以不能边走边取）
  const snap = events.findLast((e) => e.seq <= upToSeq && e.type === "context/snapshot");
  const timezone = (snap?.type === "context/snapshot" && snap.timezone) || "UTC";
  const messages: Message[] = [];
  if (comp?.type === "context/compacted") messages.push({ role: "user", content: summaryMessage(comp, events), timestamp: Date.parse(comp.ts) });
  for (const e of events) {
    if (e.seq > upToSeq) break;
    if (e.type === "context/snapshot") systemPrompt = e.systemPrompt;
    if (comp?.type === "context/compacted" && e.seq < comp.firstKeptSeq) continue;
    const timestamp = Date.parse(e.ts);
    switch (e.type) {
      case "inbox/received":
        messages.push({ role: "user", content: `${stamp(e.ts, timezone)} ${e.text}`, timestamp });
        break;
      case "notice":
        messages.push({ role: "user", content: `[系统提示] ${e.text}`, timestamp });
        break;
      case "llm/response":
        // 失败的回复（出错/中断）留在日志里供排查，但不进上下文
        // 被长度上限截断、一个字都没有的回复（常见于上下文超长）也不进：空的助手消息会让有些服务商报错
        if (e.message.stopReason !== "error" && e.message.stopReason !== "aborted" && !(e.message.stopReason === "length" && e.message.content.length === 0))
          messages.push(e.message);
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
