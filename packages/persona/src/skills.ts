import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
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
    // 坏条目（SKILL.md 是目录、读不了、是管道、名字怪）一律跳过：这里抛错会让这个分身每一轮都起不来
    const names = list(dir)
      .filter((n) => NAME.test(n) && isFile(join(dir, n, "SKILL.md")))
      .sort();
    const lines = names.slice(0, max).map((n) => {
      const what = describe(head(join(dir, n, "SKILL.md")));
      return `- ${n}${what ? `：${what}` : ""}`;
    });
    return [
      `## 你的技能\n技能在 ${join(dir, "<名字>", "SKILL.md")}，开头一句写什么时候用；下面只列名字和这句话，用到时读全文。`,
      ...(lines.length ? lines : ["（还没有）"]),
      ...(names.length > max ? [`（还有 ${names.length - max} 个没列出，在 ${dir}）`] : []),
    ].join("\n");
  };
}

const NAME = /^[\w.-]{1,64}$/; // 名字会原样进系统提示，不许带换行之类
const list = (dir: string) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
};
// 只认普通文件（管道一读就卡住整个进程）
const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
// 描述只在开头：读前 4KB 就够，大文件也不拖慢每一轮
function head(p: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(p, "r");
    const buf = Buffer.alloc(4096);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 一句描述：有 frontmatter 就取 description，否则取第一行非空内容（去掉标题的 #）。 */
function describe(raw: string): string {
  const text = raw.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  const desc = fm && /^description:\s*(.+)$/m.exec(fm[1]!);
  if (desc) return desc[1]!.trim().slice(0, 120);
  const body = fm ? text.slice(fm[0].length) : text;
  const first = body.split("\n").find((l) => l.trim()) ?? "";
  return first.replace(/^#+\s*/, "").trim().slice(0, 120);
}
