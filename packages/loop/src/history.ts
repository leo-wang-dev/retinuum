import { int, obj, opt, type Static } from "@earendil-works/pi-schema";
import { formatEvent, type EventLog, type HarnessEvent } from "@retinuum/core";
import type { ToolDefinition } from "./tool.ts";

const params = obj({ seq: int({ description: "事件编号，例如占位文本或摘要里的 #1234" }), count: opt(int({ description: "连续读几条，默认 1，最多 20" })) });

export function fullText(e: HarnessEvent): string {
  switch (e.type) {
    case "inbox/received":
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
    async execute({ seq, count }) {
      const n = Math.min(Math.max(count ?? 1, 1), 20);
      const hits = (await log.readAll()).filter((e) => e.seq >= seq && e.seq < seq + n);
      if (hits.length === 0) return { content: [{ type: "text", text: `没有编号 #${seq} 的事件。` }], isError: true };
      const text = hits.map((e) => [formatEvent(e), fullText(e)].filter(Boolean).join("\n")).join("\n\n");
      return { content: [{ type: "text", text }] };
    },
  };
}
