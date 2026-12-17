import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bool, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";

/**
 * 整理后的记忆（设计文档 5.8 存储第 3 层）：文本文件，每条一行，带日期和来源。
 *   <root>/shared.md          所有分身都能看到（主人姓名、时区、语言）
 *   <root>/<persona>/facts.md 这个分身记下的关于主人的事实
 * 主人可以直接手改；不带 [日期 来源] 前缀的行原样显示。
 */
const sharedPath = (root: string) => join(root, "shared.md");
const factsPath = (root: string, persona: string) => join(root, persona, "facts.md");

const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const read = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const ENTRY = /^- \[(\d{4}-\d{2}-\d{2}) [^\]]*\] (.*)$/;

const params = obj({
  text: str({ description: "要记住的一件事，写成能独立看懂的一句话（写明是谁、什么事）" }),
  shared: opt(bool({ description: "主人的姓名、时区、语言这类所有分身都该知道的，设为 true" })),
});

/** remember：主人明确说"记住"时用。只在主人自己的对话里可用。 */
export function rememberTool(opts: { root: string; now?: () => Date }): ToolDefinition<Static<typeof params>> {
  const now = opts.now ?? (() => new Date());
  return {
    tool: {
      name: "remember",
      description: "主人明确要你记住某件事时用（\"记住……\"\"以后……\"）。写进长期记忆，以后每次对话都看得到。不要用来记临时的事。",
      parameters: params,
    },
    // 长期写入：沾染过外部内容的轮次里要先经主人审批（防止网页借它写假记忆）
    outbound: true,
    idempotent: true, // 重复记同一条会被跳过
    async execute({ text, shared }, ctx) {
      if (ctx.key.trust.kind !== "owner") return { content: [{ type: "text", text: "只有主人自己的对话里能写长期记忆。" }], isError: true };
      const line = text.replace(/\s+/g, " ").trim();
      if (!line) return { content: [{ type: "text", text: "没有要记的内容。" }], isError: true };
      const path = shared ? sharedPath(opts.root) : factsPath(opts.root, ctx.key.persona);
      if (read(path).split("\n").some((l) => (ENTRY.exec(l)?.[2] ?? l) === line)) return { content: [{ type: "text", text: "这条已经记过了。" }] };
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `- [${localDate(now())} ${ctx.key.thread}] ${line}\n`);
      return { content: [{ type: "text", text: `记下了：${line}` }] };
    },
  };
}

function age(date: string, now: Date): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(y, m - 1, d).getTime()) / 86_400_000);
  return days <= 0 ? "今天" : `${days} 天前`;
}

const lines = (text: string, now: Date) =>
  text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const m = ENTRY.exec(l);
      return m ? `- ${m[2]}（${age(m[1]!, now)}）` : l.startsWith("- ") ? l : `- ${l}`;
    });

/**
 * 常驻的记忆目录（每轮开始取一次，放进系统提示词）：主人私聊看共享层和本分身的事实；群只看共享层；其他看不到。
 * 太长时保留最新的 maxLines 条（设计文档 5.9：常驻目录最多 200 行）。
 */
export function memoryDirectory(opts: { root: string; now?: () => Date; maxLines?: number }): (key: ThreadKey) => string {
  const max = opts.maxLines ?? 200;
  return (key) => {
    if (key.trust.kind !== "owner" && key.trust.kind !== "group") return "";
    const now = (opts.now ?? (() => new Date()))();
    const shared = lines(read(sharedPath(opts.root)), now);
    let facts = key.trust.kind === "owner" ? lines(read(factsPath(opts.root, key.persona)), now) : [];
    const room = Math.max(0, max - shared.length);
    const dropped = Math.max(0, facts.length - room);
    facts = facts.slice(dropped);
    if (shared.length + facts.length === 0) return "";
    const out = ["## 记忆", "以下是记下的关于主人的事（括号里是记下的时间）。问到过去的事、人名、日期时，先用 memory_search 查长期记忆、history_search 查原话，再回答。"];
    out.push(...shared, ...facts);
    if (dropped > 0) out.push(`（还有 ${dropped} 条较早的没列出，用 memory_search 查）`);
    return out.join("\n");
  };
}
