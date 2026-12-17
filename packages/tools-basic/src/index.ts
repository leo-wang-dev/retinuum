import type { ToolDefinition } from "@retinuum/loop";
import { bash, bashTool, type BashWrap } from "./bash.ts";
import { edit } from "./edit.ts";
import { read } from "./read.ts";
import { write } from "./write.ts";

export { bash, bashTool, edit, read, write, type BashWrap };

/** wrap：开了沙箱时，bash 命令经它包装后在沙箱里跑。 */
export function basicTools(o: { wrap?: BashWrap } = {}): ToolDefinition[] {
  return [read, write, edit, o.wrap ? bashTool({ wrap: o.wrap }) : bash];
}
