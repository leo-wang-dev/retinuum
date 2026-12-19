import type { ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";
import { bash, bashTool, type BashWrap } from "./bash.ts";
import { edit } from "./edit.ts";
import { read } from "./read.ts";
import { sendFile } from "./send-file.ts";
import { fail } from "./util.ts";
import { write } from "./write.ts";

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
  return [...(o.confine ? files.map((t) => confined(t, o.confine!)) : files), o.wrap ? bashTool({ wrap: o.wrap }) : bash] as ToolDefinition[];
}

function confined<A extends { path: string }>(t: ToolDefinition<A>, confine: Confine): ToolDefinition<A> {
  return {
    ...t,
    async execute(args, ctx) {
      let path: string;
      try {
        path = confine(ctx.key, ctx.cwd, args.path);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      return t.execute({ ...args, path }, ctx);
    },
  };
}
