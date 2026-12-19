import type { ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";
import { bash, bashTool, type BashWrap } from "./bash.ts";
import { edit, editTool } from "./edit.ts";
import { read, readTool } from "./read.ts";
import { sendFile, sendFileTool } from "./send-file.ts";
import { fail } from "./util.ts";
import { write, writeTool } from "./write.ts";

export { bash, bashTool, edit, read, sendFile, write, type BashWrap };
export { MAX_SEND_BYTES, SENT_FILE_PREFIX } from "./send-file.ts";

/** 把路径解析成这条线能用的绝对路径；不许用就抛错（见 @retinuum/sandbox 的 confine）。 */
export type Confine = (key: ThreadKey, cwd: string, path: string) => string;

/**
 * 开了沙箱时：wrap 让 bash 命令在沙箱里跑；confine 管 read/write/edit 能碰哪些路径
 * （这三个工具在本进程里跑，沙箱管不到它们）。
 */
export function basicTools(o: { wrap?: BashWrap; confine?: Confine } = {}): ToolDefinition[] {
  const files = [read, write, edit, sendFile] as ToolDefinition<{ path: string }>[];
  // 非主人的线用 pinned 版：打开时路径里不许有符号链接，打开的就是 confine 检查过的那个（见 util.ts 的 openFile）
  const pinned = [readTool, writeTool, editTool, sendFileTool].map((make) => make({ pinned: true })) as ToolDefinition<{ path: string }>[];
  return [...(o.confine ? files.map((t, i) => confined(t, pinned[i]!, o.confine!)) : files), o.wrap ? bashTool({ wrap: o.wrap }) : bash] as ToolDefinition[];
}

function confined<A extends { path: string }>(t: ToolDefinition<A>, strict: ToolDefinition<A>, confine: Confine): ToolDefinition<A> {
  return {
    ...t,
    async execute(args, ctx) {
      let path: string;
      try {
        path = confine(ctx.key, ctx.cwd, args.path);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      return (ctx.key.trust.kind === "owner" ? t : strict).execute({ ...args, path }, ctx);
    },
  };
}
