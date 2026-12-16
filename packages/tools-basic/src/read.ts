import { readFile } from "node:fs/promises";
import { int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { clipMiddle, errText, fail, ok, resolvePath } from "./util.ts";

const params = obj({
  path: str({ description: "文件路径，相对路径按工作目录解析" }),
  offset: opt(int({ description: "从第几行开始（1 起）", minimum: 1 })),
  limit: opt(int({ description: "最多读几行", minimum: 1 })),
});

export const read: ToolDefinition<Static<typeof params>> = {
  tool: { name: "read", description: "读取文本文件内容。", parameters: params },
  idempotent: true,
  async execute({ path, offset, limit }, ctx) {
    try {
      const text = await readFile(resolvePath(ctx.cwd, path), "utf8");
      if (offset === undefined && limit === undefined) return ok(clipMiddle(text));
      const start = (offset ?? 1) - 1;
      const lines = text.split("\n");
      return ok(clipMiddle(lines.slice(start, limit === undefined ? undefined : start + limit).join("\n")));
    } catch (err) {
      return fail(errText(err));
    }
  },
};
