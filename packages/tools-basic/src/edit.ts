import { readFile, writeFile } from "node:fs/promises";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { errText, fail, ok, resolvePath } from "./util.ts";

const params = obj({
  path: str({ description: "文件路径，相对路径按工作目录解析" }),
  old_text: str({ description: "要替换的原文，必须在文件中恰好出现一次" }),
  new_text: str({ description: "替换后的文本" }),
});

export const edit: ToolDefinition<Static<typeof params>> = {
  tool: { name: "edit", description: "把文件里唯一的一段原文替换成新文本。", parameters: params },
  idempotent: false,
  async execute({ path, old_text, new_text }, ctx) {
    try {
      const full = resolvePath(ctx.cwd, path);
      const text = await readFile(full, "utf8");
      const count = text.split(old_text).length - 1;
      if (count !== 1) return fail(`old_text 在 ${path} 中出现了 ${count} 次，必须恰好 1 次；请带上更多上下文。`);
      await writeFile(full, text.replace(old_text, () => new_text));
      return ok(`已修改 ${path}`);
    } catch (err) {
      return fail(errText(err));
    }
  },
};
