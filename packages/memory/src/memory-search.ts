import { int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { wrapExternal, type ToolDefinition } from "@retinuum/loop";
import { readableProjects, type ClaudeMem } from "./claude-mem.ts";
import type { MemoryIndex } from "./index-db.ts";

const params = obj({
  query: str({ description: "一两个关键词：人名、事情、偏好（如\"周岚\"\"香菜\"）。词越少越容易命中" }),
  limit: opt(int({ description: "最多返回几条，默认 10，最多 20", minimum: 1 })),
});

/**
 * memory_search：查从过去对话里提炼出的长期记忆（偏好、人、计划、承诺）。
 * 查哪些 project 由调用方所在线的信任域决定，每个 project 单独查，模型改不了范围。
 */
export function memorySearchTool(opts: { mem: ClaudeMem; index: MemoryIndex }): ToolDefinition<Static<typeof params>> {
  return {
    tool: {
      name: "memory_search",
      description: "查长期记忆：从过去所有对话里提炼出的主人偏好、人物、计划、承诺、决定。想不起主人说过什么、某人是谁时先查这里；要原话再用 history_search。",
      parameters: params,
    },
    idempotent: true,
    async execute({ query, limit }, ctx) {
      const n = Math.min(limit ?? 10, 20);
      const projects = readableProjects(ctx.key, opts.index.groups(ctx.key.persona));
      if (projects.length === 0) return { content: [{ type: "text", text: "这段对话没有长期记忆可查。" }] };
      const all = (q: string) => Promise.all(projects.map((p) => opts.mem.search(p, q, n))).then((r) => r.flat());
      let rows = await all(query);
      rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const terms = [...new Set(query.split(/\s+/).filter(Boolean))];
      if (rows.length === 0 && terms.length > 1) {
        // 一条都没有同时含所有词（模型常一次塞好几个近义词）：每个词分别查，命中词多的在前，同样多的新的在前
        const count = new Map<number, { row: (typeof rows)[number]; n: number }>();
        for (const t of terms)
          for (const r of await all(t)) {
            const c = count.get(r.id) ?? { row: r, n: 0 };
            c.n++;
            count.set(r.id, c);
          }
        rows = [...count.values()].sort((a, b) => b.n - a.n || b.row.createdAt.localeCompare(a.row.createdAt)).map((c) => c.row);
      }
      if (rows.length === 0) return { content: [{ type: "text", text: `长期记忆里没有找到"${query}"。` }] };
      let external = false;
      const lines = rows.slice(0, n).map((r) => {
        let body = [r.title, ...r.facts.map((f) => `- ${f}`)].join("\n");
        // 群里提炼的记忆可能来自群成员，按外部内容对待
        if (r.project !== ctx.key.persona) {
          external = true;
          body = wrapExternal(body, `记忆 ${r.project}`);
        }
        return `#${r.id} ${r.createdAt.slice(0, 10)} [${r.type}] ${body}`;
      });
      return { content: [{ type: "text", text: lines.join("\n\n") }], ...(external ? { external: true } : {}) };
    },
  };
}
