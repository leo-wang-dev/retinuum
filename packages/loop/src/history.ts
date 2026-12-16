import { int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { formatEvent, type EventLog, type HarnessEvent } from "@retinuum/core";
import type { ToolDefinition } from "./tool.ts";

const params = obj({
  seq: int({ description: "事件编号，例如占位文本或摘要里的 #1234" }),
  count: opt(int({ description: "连续读几条，默认 1，最多 20" })),
  offset: opt(int({ description: "每条原文从第几个字开始读（分段读超长内容），默认 0", minimum: 0 })),
});
/** 每条原文一次最多返回这么多字，超长的分段读。 */
const PAGE = 20_000;

export function fullText(e: HarnessEvent): string {
  switch (e.type) {
    case "inbox/received":
      return e.fullText ?? e.text;
    case "inbox/queued":
      return e.text;
    case "notice":
      return e.text;
    case "tool/result":
      return e.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n");
    case "tool/call":
      return JSON.stringify(e.args);
    case "llm/response":
      return e.message.content
        .map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? `[调用 ${c.name} ${JSON.stringify(c.arguments)}]` : ""))
        .filter(Boolean)
        .join("\n");
    case "context/compacted":
      return e.summary;
    default:
      return "";
  }
}

/** 按编号读本条对话线日志的原文。只读这一条线，不会读到别的对话。 */
export function historyReadTool(log: EventLog): ToolDefinition<Static<typeof params>> {
  return {
    tool: { name: "history_read", description: "按事件编号读取本对话的历史原文（被清除的旧工具输出、摘要里引用的 #编号）。", parameters: params },
    idempotent: true,
    async execute({ seq, count, offset = 0 }) {
      const n = Math.min(Math.max(count ?? 1, 1), 20);
      const hits = (await log.readAll()).filter((e) => e.seq >= seq && e.seq < seq + n);
      if (hits.length === 0) return { content: [{ type: "text", text: `没有编号 #${seq} 的事件。` }], isError: true };
      const page = (t: string) => {
        if (offset === 0 && t.length <= PAGE) return t;
        const end = Math.min(t.length, offset + PAGE);
        const more = end < t.length ? `；继续读用 offset=${end}` : "";
        return `${t.slice(offset, end)}\n（第 ${offset}–${end} 字，共 ${t.length} 字${more}）`;
      };
      // 一次读多条时总量也有上限：放不下的不显示，告诉模型从哪条接着读
      const blocks: string[] = [];
      let size = 0;
      for (const e of hits) {
        const block = [formatEvent(e), page(fullText(e))].filter(Boolean).join("\n");
        if (blocks.length > 0 && size + block.length > PAGE) {
          blocks.push(`（#${e.seq} 起的条目没有显示：一次最多返回约 ${PAGE} 字，请从 #${e.seq} 接着读，或减小 count）`);
          break;
        }
        blocks.push(block);
        size += block.length;
      }
      const text = blocks.join("\n\n");
      return { content: [{ type: "text", text }] };
    },
  };
}

const searchParams = obj({
  query: str({ description: "要找的词，空格分开的多个词都要出现（不分大小写）" }),
  limit: opt(int({ description: "最多返回几条，默认 10，最多 20", minimum: 1 })),
});
const SEARCHABLE = new Set(["inbox/received", "llm/response", "tool/result", "notice", "context/compacted"]);
const MAX_HITS = 20;

/** 在本条对话线的日志里全文搜，最新的在前；返回编号和片段，细节再用 history_read 取。 */
export function historySearchTool(log: EventLog): ToolDefinition<Static<typeof searchParams>> {
  return {
    tool: {
      name: "history_search",
      description: "在本对话的全部历史里按关键词搜（包括已被压缩掉的部分）。返回事件编号和片段；要看全文用 history_read。",
      parameters: searchParams,
    },
    idempotent: true,
    async execute({ query, limit }) {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      if (terms.length === 0) return { content: [{ type: "text", text: "query 不能为空。" }], isError: true };
      const n = Math.min(limit ?? 10, MAX_HITS);
      const hits: string[] = [];
      let total = 0;
      const events = await log.readAll();
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        // 历史工具自己的输出是旧内容的复印件，不再搜，免得一条事实被搜出好几遍
        if (!SEARCHABLE.has(e.type) || (e.type === "tool/result" && e.name.startsWith("history_"))) continue;
        const text = fullText(e);
        const lower = text.toLowerCase();
        if (!terms.every((t) => lower.includes(t))) continue;
        total++;
        if (hits.length >= n) continue;
        const at = lower.indexOf(terms[0]!);
        const start = Math.max(0, at - 60);
        const snippet = (start > 0 ? "…" : "") + text.slice(start, at + 120).replace(/\s+/g, " ") + (at + 120 < text.length ? "…" : "");
        const who = e.type === "inbox/received" ? e.source : e.type === "tool/result" ? e.name : e.type === "llm/response" ? "助理" : e.type;
        hits.push(`#${e.seq} ${e.ts.slice(0, 16).replace("T", " ")} ${who}：${snippet}`);
      }
      if (hits.length === 0) return { content: [{ type: "text", text: `没有找到同时包含"${terms.join(" ")}"的记录。` }] };
      const more = total > hits.length ? `\n（共 ${total} 条，只显示最近 ${hits.length} 条；换更具体的词缩小范围）` : "";
      return { content: [{ type: "text", text: hits.join("\n") + more }] };
    },
  };
}
