import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { HarnessEvent } from "@retinuum/core";
import { estimateTokens } from "./estimate.ts";
import { fullText } from "./history.ts";
import { clearedPlaceholder } from "./project.ts";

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
  /** 单条收到的消息超过这么多字符，进上下文时只留开头和结尾（原文留在日志里）。 */
  maxMessageChars: number;
}

export const defaultCompaction: CompactionLimits = { ratio: 0.5, cap: 150_000, keepTailTokens: 20_000, clearMinChars: 2_000, clearAtLeastTokens: 10_000, maxMessageChars: 30_000 };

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

/** 摘要必须有的九节，顺序固定。 */
export const SUMMARY_SECTIONS = [
  "## 当前目标",
  "## 主人的规矩和偏好",
  "## 已完成",
  "## 进行中和下一步",
  "## 关键决定",
  "## 错误和修法",
  "## 未回应的请求",
  "## 精确标识",
  "## 承诺",
] as const;

const okResponse = (e: HarnessEvent) => e.type === "llm/response" && e.message.stopReason !== "error" && e.message.stopReason !== "aborted";

/**
 * 摘要和原样保留的分界：返回 firstKeptSeq。
 * 只切在主人/系统消息（inbox/received）或一条成功回复（它的工具结果都在它后面）上，所以工具调用和结果不会被拆开。
 * 优先选在 tailStart 之后（不含它本身，尾部严格小于 keepTailTokens：一条超大消息不会把自己留在尾部）；之后没有可切的点，就退到它及之前最近的一个。
 */
export function pickCut(events: HarnessEvent[], keepTailTokens: number): number {
  const start = tailStart(events, keepTailTokens);
  const isCut = (e: HarnessEvent) => e.type === "inbox/received" || okResponse(e);
  return (events.find((e) => e.seq > start && isCut(e)) ?? events.findLast((e) => e.seq <= start && isCut(e)) ?? events[0])?.seq ?? 0;
}

/** 有问题返回原因，合格返回 null。 */
export function checkSummary(text: string, events: HarnessEvent[]): string | null {
  const missing = SUMMARY_SECTIONS.filter((h) => !text.includes(h));
  if (missing.length) return `缺少：${missing.join("、")}`;
  const seqs = new Set(events.map((e) => e.seq));
  // 只核对出处括号里的编号，如 (#12) 或（#8，#11）；正文里的 PR #4821、issue #77 是普通标识，不算引用
  const cites = [...text.matchAll(/[(（]\s*#\d+(?:\s*[,，、]\s*#\d+)*\s*[)）]/g)].flatMap((g) => [...g[0].matchAll(/#(\d+)/g)]);
  const bad = cites.map((m) => Number(m[1])).filter((n) => !seqs.has(n));
  if (bad.length) return `引用了不存在的事件 ${bad.map((n) => `#${n}`).join(" ")}`;
  return null;
}

const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[已遮盖]"],
  [/sk-[A-Za-z0-9_-]{16,}/g, "[已遮盖]"],
  [/AKIA[0-9A-Z]{16}/g, "[已遮盖]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[已遮盖]"],
];

/** 摘要落盘前遮掉常见密钥格式。 */
export function redact(text: string): string {
  return SECRET_PATTERNS.reduce((s, [re, to]) => s.replace(re, to), text);
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** 一条事件在摘要请求里的样子：#seq 角色：原文。被清理的工具结果仍用占位。 */
function transcriptLine(e: HarnessEvent, cleared: Set<number>): string | undefined {
  switch (e.type) {
    case "inbox/received":
      return `#${e.seq} ${e.source === "owner" ? "主人" : e.source}：${e.text}`;
    case "notice":
      return `#${e.seq} 系统提示：${e.text}`;
    case "llm/response":
      return okResponse(e) ? `#${e.seq} 助手：${fullText(e)}` : undefined;
    case "tool/result":
      return `#${e.seq} 工具结果 ${e.name}${e.isError ? "（出错）" : ""}：${cleared.has(e.seq) ? clearedPlaceholder(e.seq) : fullText(e)}`;
    default:
      return undefined;
  }
}

const INSTRUCTION = `请为上面这段对话记录写一份交接摘要，供之后的你接着工作。要求：
- 严格使用下面九个二级标题，按这个顺序，没有内容的写"无"：
${SUMMARY_SECTIONS.join("\n")}
- "已完成"按编号列出，用过去时，每条末尾标出处 (#编号)，编号就是记录里每条前面的 #数字；其他各节能标出处的也标上。
- 路径、ID、数字、单号、命令原样照抄，一字不改。
- 主人定的规矩和偏好尽量引用原话。
- 只写记录里有的事实，不要编造；不要写密钥、密码、令牌。
- 主人的原话系统会另外原文附上，摘要里不必逐句复述。`;

const INCREMENTAL = `- 这是增量更新：以 <上一份摘要> 为基础，保留其中仍然有效的全部信息，把已经做完的事从"进行中和下一步"挪到"已完成"，再补上这段记录里的新内容。`;

/** 摘要请求：同一个系统提示 + 一条 user 消息（上一份摘要、带编号的记录、指令）。不带工具。 */
export function summaryRequest(
  events: HarnessEvent[],
  span: { fromSeq: number; toSeq: number },
  prevSummary: string | undefined,
  systemPrompt: string,
): Context {
  const cleared = new Set(events.flatMap((e) => (e.type === "context/cleared" ? e.seqs : [])));
  const lines = events.filter((e) => e.seq >= span.fromSeq && e.seq <= span.toSeq).flatMap((e) => transcriptLine(e, cleared) ?? []);
  const parts = [
    ...(prevSummary ? [`<上一份摘要>\n${prevSummary}\n</上一份摘要>`] : []),
    `<对话记录>\n${lines.join("\n\n")}\n</对话记录>`,
    prevSummary ? `${INSTRUCTION}\n${INCREMENTAL}` : INSTRUCTION,
  ];
  return { systemPrompt, messages: [{ role: "user", content: parts.join("\n\n"), timestamp: Date.now() }], tools: [] };
}

export const assistantText = (m: AssistantMessage) => m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");

/** 摘要失败时的机械记录：不调模型，保留上一份摘要、工具调用清单和最后一条回复。 */
export function fallbackSummary(events: HarnessEvent[], span: { fromSeq: number; toSeq: number }, prevSummary: string | undefined): string {
  const inSpan = events.filter((e) => e.seq >= span.fromSeq && e.seq <= span.toSeq);
  const calls = inSpan.flatMap((e) => (e.type === "tool/call" ? [`- #${e.seq} ${e.name} ${clip(JSON.stringify(e.args), 120)}`] : []));
  const last = inSpan.findLast(okResponse);
  return [
    "（自动摘要失败，以下是机械记录，细节请用 history_read 按编号取原文）",
    ...(prevSummary ? [`## 之前的摘要\n${prevSummary}`] : []),
    `## 工具调用\n${calls.join("\n") || "无"}`,
    `## 最后一条回复\n${last?.type === "llm/response" ? `#${last.seq} ${clip(assistantText(last.message), 2000)}` : "无"}`,
  ].join("\n\n");
}
