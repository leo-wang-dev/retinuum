import type { HarnessEvent } from "./types.ts";

export type TraceFilter = { types?: string[]; turn?: number; since?: string };

/** types 按前缀匹配（"tool/" 命中 call/started/result）；since 为 ISO 时间，含边界。 */
export function queryTrace(events: HarnessEvent[], f: TraceFilter): HarnessEvent[] {
  return events.filter(
    (e) =>
      (!f.types || f.types.some((t) => e.type.startsWith(t))) &&
      (f.turn === undefined || e.turn === f.turn) &&
      (!f.since || e.ts >= f.since),
  );
}

const clip = (s: string, n = 80) => {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
};

function summary(e: HarnessEvent): string {
  switch (e.type) {
    case "approval/requested":
      return `${e.callId} ${e.name} ${clip(e.reason)}`;
    case "approval/answered":
      return `${e.callId} ${e.choice}`;
    case "inbox/queued":
      return `${e.source}/${e.mode}${e.msgId ? ` id=${e.msgId}` : ""} ${clip(e.text)}`;
    case "inbox/received":
      return `${e.source}/${e.mode}${e.queuedSeq ? ` from=#${e.queuedSeq}` : ""} ${clip(e.text)}`;
    case "turn/end":
      return e.error ? `${e.stop} ${clip(e.error)}` : e.stop;
    case "llm/request":
      return `${e.model} snap=#${e.snapshotSeq} upTo=#${e.upToSeq}`;
    case "llm/response": {
      const m = e.message;
      const text = m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(" ");
      const calls = m.content.filter((c) => c.type === "toolCall").length;
      return `${m.stopReason}${calls ? ` calls=${calls}` : ""} ${clip(text)}`.trim();
    }
    case "tool/call":
      return `${e.name} ${clip(JSON.stringify(e.args))}`;
    case "tool/started":
      return e.callId;
    case "tool/process":
      return `pgid=${e.pgid} ${clip(e.command)}`;
    case "tool/result": {
      const text = e.content.flatMap((c) => (c.type === "text" ? [c.text] : ["[image]"])).join(" ");
      return `${e.name}${e.isError ? " ERROR" : ""} ${clip(text)}`;
    }
    case "budget/charged":
      return `$${e.usd.toFixed(4)} in=${e.inputTokens} out=${e.outputTokens} ${e.model}`;
    case "notice":
      return clip(e.text);
    case "context/snapshot":
      return `tools=[${e.toolNames.join(",")}] prompt=${e.systemPrompt.length}ch`;
    case "context/cleared":
      return `cleared ${e.seqs.length} results`;
    case "context/compacted":
      return `keep from #${e.firstKeptSeq} before=${e.tokensBefore}${e.fallback ? " FALLBACK" : ""} ${clip(e.summary)}`;
    default:
      return "";
  }
}

/** 单行：#seq HH:MM:SS t<turn>.s<step> type 摘要（时间按本机时区）。 */
export function formatEvent(e: HarnessEvent): string {
  const time = new Date(e.ts).toTimeString().slice(0, 8);
  const pos = e.turn === undefined ? "-" : `t${e.turn}${e.step === undefined ? "" : `.s${e.step}`}`;
  return `#${e.seq} ${time} ${pos} ${e.type} ${summary(e)}`.trimEnd();
}
