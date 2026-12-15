import type { HarnessEvent } from "@retinuum/core";
import { estimateTokens } from "./tokens.ts";

export interface CompactionLimits {
  /** 触发阈值 = min(窗口 × ratio, cap, 窗口 − 最大输出)。 */
  ratio: number;
  cap: number;
  /** 尾部原样保留约这么多 token。 */
  keepTailTokens: number;
  /** 只清理长于这么多字符的工具结果。 */
  clearMinChars: number;
  /** 一次能清掉的总量不到这么多 token 就不清（每清一次都会打破提示缓存）。 */
  clearAtLeastTokens: number;
}

export const defaultCompaction: CompactionLimits = { ratio: 0.5, cap: 150_000, keepTailTokens: 20_000, clearMinChars: 2_000, clearAtLeastTokens: 10_000 };

export function threshold(llm: { contextWindow: number; maxOutput: number }, c: CompactionLimits): number {
  return Math.min(llm.contextWindow * c.ratio, c.cap, llm.contextWindow - llm.maxOutput);
}

const resultText = (e: Extract<HarnessEvent, { type: "tool/result" }>) =>
  e.content.map((c) => (c.type === "text" ? c.text : "")).join("");

/** 从末尾往前累计，攒够 keepTailTokens 的那条事件的 seq：它及之后是保留区。 */
export function tailStart(events: HarnessEvent[], keepTailTokens: number): number {
  let n = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "tool/result") n += estimateTokens(resultText(e));
    else if (e.type === "inbox/received" || e.type === "notice") n += estimateTokens(e.text);
    else if (e.type === "llm/response") n += e.message.usage.output;
    if (n >= keepTailTokens) return e.seq;
  }
  return events[0]?.seq ?? 0;
}

/** 保留区（seq ≥ keepFromSeq）之前、足够长、还没清过的 tool/result；总量不到 clearAtLeastTokens 返回 []。 */
export function planClear(
  events: HarnessEvent[],
  keepFromSeq: number,
  opts: Pick<CompactionLimits, "clearMinChars" | "clearAtLeastTokens">,
): number[] {
  const done = new Set(events.flatMap((e) => (e.type === "context/cleared" ? e.seqs : [])));
  const seqs: number[] = [];
  let tokens = 0;
  for (const e of events) {
    if (e.seq >= keepFromSeq) break;
    if (e.type !== "tool/result" || done.has(e.seq)) continue;
    const text = resultText(e);
    if (text.length <= opts.clearMinChars) continue;
    seqs.push(e.seq);
    tokens += estimateTokens(text);
  }
  return tokens >= opts.clearAtLeastTokens ? seqs : [];
}
