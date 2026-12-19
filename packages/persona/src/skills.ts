import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";

/**
 * 技能目录：每个分身自己的技能在 <root>/<分身>/skills/<名字>/SKILL.md，分身用 write/edit 自己写。
 * 系统提示里只列名字和一句描述，用到时模型自己去读全文。
 * 只给主人的线：别的线（群、访客）开着沙箱时也读不到这些文件。
 */
export function skillsDirectory({ root, max = 50 }: { root: string; max?: number }) {
  return (key: ThreadKey): string => {
    if (key.trust.kind !== "owner") return "";
    const dir = join(root, key.persona, "skills");
    // 这里抛错会让这个分身每一轮都起不来：名字怪的跳过（名字会原样进系统提示），没有 SKILL.md 的不算技能；
    // SKILL.md 坏了（是目录、是管道、读不了、frontmatter 不全）照列，写明坏在哪——分身改坏了自己的技能，下一轮就看得到
    const names = list(dir)
      .filter((n) => NAME.test(n) && exists(join(dir, n, "SKILL.md")))
      .sort();
    const lines = names.slice(0, max).map((n) => {
      const what = describe(join(dir, n, "SKILL.md"));
      return `- ${n}：${"broken" in what ? `SKILL.md 坏了：${what.broken}` : what.text}`;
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
const exists = (p: string) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};
// 描述只在开头：读前 4KB 就够，大文件也不拖慢每一轮。只读普通文件（管道一读就卡住整个进程）
function head(p: string): string | { broken: string } {
  let fd: number | undefined;
  try {
    if (!statSync(p).isFile()) return { broken: "不是普通文件" };
    fd = openSync(p, "r");
    const buf = Buffer.alloc(4096);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return { broken: "读不了" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 一句描述：有 frontmatter 就取 description，否则取第一行非空内容（去掉标题的 #）。取不到就说坏在哪。 */
function describe(p: string): { text: string } | { broken: string } {
  const raw = head(p);
  if (typeof raw !== "string") return raw;
  const text = raw.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  if (!text.trim()) return { broken: "是空的" };
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!fm && /^---\n/.test(text)) return { broken: "开头的 --- 没有配对的 ---" };
  const desc = fm && /^description:\s*(.+)$/m.exec(fm[1]!);
  if (desc) return { text: desc[1]!.trim().slice(0, 120) };
  const body = fm ? text.slice(fm[0].length) : text;
  const first = (body.split("\n").find((l) => l.trim()) ?? "").replace(/^#+\s*/, "").trim().slice(0, 120);
  return first ? { text: first } : { broken: "没有描述（frontmatter 没有 description，正文也是空的）" };
}

const SIDECAR = ".harness-written"; // 和 SKILL.md 同目录：分身最后一次写进去的内容的 sha256
const sha = (p: string) => {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return undefined; // 不存在（新技能）或读不了
  }
};

/**
 * 主人手改的技能不被分身悄悄覆盖：分身每次用 write/edit 写成 SKILL.md，把写完的内容的 sha256 记在旁边的 .harness-written。
 * 下次分身要写时，文件现在的内容和记的不一样（主人手改过，或是主人自己建的、从来没记过），这次写要主人批准（走第 3 块的审批，
 * "以后都允许"不算数）；批准、写成之后重新记，之后照常。写到一半进程被杀、没记上的，下次也会问：往安全的方向错。
 * 只管文件工具；bash 改文件管不到（和第 3 块一样，命令改什么文件看不出来）。
 */
export function guardSkills(tools: ToolDefinition[], root: string): ToolDefinition[] {
  // 同一个文件有很多写法：符号链接、macOS 的 /var 和 /private/var、不分大小写的磁盘上的 skill.md。
  // 先换成真实路径再比：最近一段存在的父目录取 realpath（新文件还不存在）；文件名本身不解析（SKILL.md 是符号链接也照样管）。
  // macOS/Windows 的磁盘默认不分大小写，比之前统一小写
  const fold = (s: string) => (process.platform === "darwin" || process.platform === "win32" ? s.toLowerCase() : s);
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      const up = dirname(p);
      return up === p ? p : join(real(up), basename(p));
    }
  };
  /** 是技能文件就给真实路径；sidecar：是旁边记 sha256 的 .harness-written（分身不许自己改，改了就能骗过检查）。 */
  const skillFile = (cwd: string, path: unknown) => {
    if (typeof path !== "string") return undefined;
    const abs = resolve(cwd, path);
    const file = join(real(dirname(abs)), basename(abs));
    const rel = relative(fold(real(resolve(root))), fold(file));
    const parts = rel.split(sep);
    if (isAbsolute(rel) || parts.length !== 4 || parts[0] === ".." || parts[1] !== fold("skills")) return undefined;
    if (parts[3] === fold(SIDECAR)) return { file, sidecar: true };
    return parts[3] === fold("SKILL.md") ? { file, sidecar: false } : undefined;
  };
  const recorded = (file: string) => {
    try {
      return readFileSync(join(dirname(file), SIDECAR), "utf8").trim();
    } catch {
      return undefined;
    }
  };
  return tools.map((t) =>
    t.tool.name !== "write" && t.tool.name !== "edit"
      ? t
      : {
          ...t,
          ask(args: { path?: unknown }, cwd: string) {
            const hit = skillFile(cwd, args.path);
            if (hit?.sidecar) return `${hit.file} 记着技能文件是不是你上次写的，改它要主人确认`;
            const file = hit?.file;
            const now = file && sha(file);
            if (!file || now === undefined || now === recorded(file)) return t.ask?.(args, cwd);
            return `${file} 不是你上次写的样子（主人手改过，或是主人自己建的），覆盖要主人确认`;
          },
          async execute(args: { path?: unknown }, ctx) {
            const out = await t.execute(args, ctx);
            const hit = skillFile(ctx.cwd, args.path);
            const file = hit && !hit.sidecar ? hit.file : undefined;
            const now = file && !out.isError ? sha(file) : undefined;
            if (file && now) {
              try {
                writeFileSync(join(dirname(file), SIDECAR), now);
              } catch {} // 没记上：下次写会多问一次主人
            }
            return out;
          },
        },
  );
}
