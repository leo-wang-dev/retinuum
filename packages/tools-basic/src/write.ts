import { constants } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { errText, fail, ok, openRegular, resolvePath, writeAll } from "./util.ts";

const params = obj({
  path: str({ description: "文件路径，相对路径按工作目录解析；目录不存在会自动创建" }),
  content: str({ description: "完整文件内容（覆盖写入）" }),
});

/** pinned：路径里不许有符号链接（非主人的线，见 openFile）。 */
export function writeTool(o: { pinned?: boolean } = {}): ToolDefinition<Static<typeof params>> {
  return {
    tool: { name: "write", description: "写入文件，已存在则整体覆盖。", parameters: params },
    idempotent: false,
    async execute({ path, content }, ctx) {
      try {
        const full = resolvePath(ctx.cwd, path);
        await mkdir(dirname(full), { recursive: true });
        const fh = await openRegular(full, constants.O_WRONLY | constants.O_CREAT, o.pinned);
        try {
          await fh.truncate(0);
          await writeAll(fh, content);
        } finally {
          await fh.close();
        }
        return ok(`已写入 ${path}（${Buffer.byteLength(content)} 字节）`);
      } catch (err) {
        return fail(errText(err));
      }
    },
  };
}

export const write = writeTool();
