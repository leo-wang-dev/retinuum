import { int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { wrapExternal, type ToolDefinition } from "@retinuum/loop";
import type { MemoryIndex } from "./index-db.ts";

const params = obj({
  query: str({ description: "要找的词，空格分开的多个词都要出现（不分大小写，两个字的人名也行）" }),
  limit: opt(int({ description: "最多返回几条，默认 10，最多 20", minimum: 1 })),
});

/**
 * 跨对话线的 history_search（替换 loop 里只搜当前线的版本）。能搜哪些线由调用方所在线的信任域决定，模型改不了。
 */
export function historySearchTool(index: MemoryIndex): ToolDefinition<Static<typeof params>> {
  return {
    tool: {
      name: "history_search",
      description: "在过去的对话里按关键词搜（本对话，以及你能看到的其他对话，例如主人所在的群）。返回编号和片段；本对话的全文用 history_read 取。",
      parameters: params,
    },
    idempotent: true,
    async execute({ query, limit }, ctx) {
      const hits = index.search({ query, viewer: ctx.key, limit: Math.min(limit ?? 10, 20) });
      if (hits.length === 0) return { content: [{ type: "text", text: `没有找到同时包含"${query}"的记录。` }] };
      const terms = query.split(/\s+/).filter(Boolean);
      let external = false;
      const lines = hits.map((h) => {
        const at = Math.max(0, h.text.search(new RegExp(terms[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")));
        const start = Math.max(0, at - 60);
        let snippet = (start > 0 ? "…" : "") + h.text.slice(start, at + 120).replace(/\s+/g, " ") + (at + 120 < h.text.length ? "…" : "");
        // 主人线以外（群）的内容一律按外部：群成员可能借助理的嘴说话，助理在群里的回复也不可信
        if (h.external || h.trustKind !== "owner") {
          external = true;
          snippet = wrapExternal(snippet, `历史 ${h.thread} #${h.seq}`);
        }
        const where = h.thread === ctx.key.thread ? "" : `[${h.thread}] `;
        return `${where}#${h.seq} ${h.ts.slice(0, 16).replace("T", " ")} ${h.who}：${snippet}`;
      });
      return { content: [{ type: "text", text: lines.join("\n") }], ...(external ? { external: true } : {}) };
    },
  };
}
