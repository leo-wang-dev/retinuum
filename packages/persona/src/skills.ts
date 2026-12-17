import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";

/**
 * 技能目录：每个分身自己的技能在 <root>/<分身>/skills/<名字>/SKILL.md，分身用 write/edit 自己写。
 * 系统提示里只列名字和一句描述，用到时模型自己去读全文。
 * 只给主人的线：别的线（群、访客）开着沙箱时也读不到这些文件。
 */
export function skillsDirectory({ root, max = 50 }: { root: string; max?: number }) {
  return (key: ThreadKey): string => {
    if (key.trust.kind !== "owner") return "";
    const dir = join(root, key.persona, "skills");
    const names = existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "SKILL.md")))
          .map((d) => d.name)
          .sort()
      : [];
    const lines = names.slice(0, max).map((n) => {
      const what = describe(readFileSync(join(dir, n, "SKILL.md"), "utf8"));
      return `- ${n}${what ? `：${what}` : ""}`;
    });
    return [
      `## 你的技能\n技能在 ${join(dir, "<名字>", "SKILL.md")}，开头一句写什么时候用；下面只列名字和这句话，用到时读全文。`,
      ...(lines.length ? lines : ["（还没有）"]),
      ...(names.length > max ? [`（还有 ${names.length - max} 个没列出，在 ${dir}）`] : []),
    ].join("\n");
  };
}

/** 一句描述：有 frontmatter 就取 description，否则取第一行非空内容（去掉标题的 #）。 */
function describe(text: string): string {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  const desc = fm && /^description:\s*(.+)$/m.exec(fm[1]!);
  if (desc) return desc[1]!.trim().slice(0, 120);
  const body = fm ? text.slice(fm[0].length) : text;
  const first = body.split("\n").find((l) => l.trim()) ?? "";
  return first.replace(/^#+\s*/, "").trim().slice(0, 120);
}
