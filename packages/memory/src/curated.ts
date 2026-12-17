import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";

/**
 * 记忆文件（设计文档 5.8 存储第 3 层）：两份 markdown，模型自己用 write/edit 改，主人也可以手改。
 *   <root>/shared.md          所有分身共享
 *   <root>/<persona>/facts.md 这个分身自己的
 * 写什么、怎么写由模型决定（像 Grok Bot："Bot 自己决定记什么"）。沾染的轮次里写文件要主人确认（第 3 块），不另设工具。
 */
const read = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

/**
 * 每轮开头放进系统提示词：文件在哪、里面写了什么。只给主人的线（群、访客看不到）；太长时留最新的 maxLines 行。
 */
export function memoryDirectory(opts: { root: string; maxLines?: number }): (key: ThreadKey) => string {
  const max = opts.maxLines ?? 200;
  return (key) => {
    if (key.trust.kind !== "owner") return "";
    const shared = join(opts.root, "shared.md");
    const own = join(opts.root, key.persona, "facts.md");
    const lines = (p: string) => read(p).split("\n").filter((l) => l.trim());
    // 太长时先保住共享层（主人的姓名、时区这类），截自己那份里较早的
    const sharedLines = lines(shared);
    const ownLines = lines(own);
    const dropped = Math.max(0, ownLines.length - Math.max(0, max - sharedLines.length));
    return [
      `## 记忆\n记忆文件：${shared}（所有分身共享）、${own}（你自己的）。每轮开头读进来（内容就是下面这些），你可以改。`,
      ...(sharedLines.length + ownLines.length === 0 ? ["（两个文件都还是空的）"] : []),
      ...sharedLines,
      ...ownLines.slice(dropped),
      ...(dropped > 0 ? [`（还有 ${dropped} 行没列出，在上面两个文件里）`] : []),
    ].join("\n");
  };
}
