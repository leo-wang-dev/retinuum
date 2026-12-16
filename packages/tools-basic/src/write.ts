import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { errText, fail, ok, resolvePath } from "./util.ts";

const params = obj({
  path: str({ description: "文件路径，相对路径按工作目录解析；目录不存在会自动创建" }),
  content: str({ description: "完整文件内容（覆盖写入）" }),
});

export const write: ToolDefinition<Static<typeof params>> = {
  tool: { name: "write", description: "写入文件，已存在则整体覆盖。", parameters: params },
  idempotent: false,
  async execute({ path, content }, ctx) {
    try {
      const full = resolvePath(ctx.cwd, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
      return ok(`已写入 ${path}（${Buffer.byteLength(content)} 字节）`);
    } catch (err) {
      return fail(errText(err));
    }
  },
};
