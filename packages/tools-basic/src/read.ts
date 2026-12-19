import { constants } from "node:fs";
import { int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { clipMiddle, errText, fail, ok, openRegular, resolvePath } from "./util.ts";

const params = obj({
  path: str({ description: "文件路径，相对路径按工作目录解析" }),
  offset: opt(int({ description: "从第几行开始（1 起）", minimum: 1 })),
  limit: opt(int({ description: "最多读几行", minimum: 1 })),
});

/** pinned：路径里不许有符号链接（非主人的线，见 openFile）。 */
export function readTool(o: { pinned?: boolean } = {}): ToolDefinition<Static<typeof params>> {
  return {
    tool: { name: "read", description: "读取文本文件内容。", parameters: params },
    idempotent: true,
    async execute({ path, offset, limit }, ctx) {
      try {
        const fh = await openRegular(resolvePath(ctx.cwd, path), constants.O_RDONLY, o.pinned);
        const text = await fh.readFile("utf8").finally(() => fh.close());
        if (offset === undefined && limit === undefined) return ok(clipMiddle(text));
        const start = (offset ?? 1) - 1;
        const lines = text.split("\n");
        return ok(clipMiddle(lines.slice(start, limit === undefined ? undefined : start + limit).join("\n")));
      } catch (err) {
        return fail(errText(err));
      }
    },
  };
}

export const read = readTool();
