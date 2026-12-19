import { realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { errText, fail, ok, resolvePath } from "./util.ts";

const params = obj({ path: str({ description: "要发的文件路径，相对路径按工作目录解析" }) });

/** 结果里这一行后面是文件的绝对路径：一轮结束时 Home 据此把文件交给渠道。 */
export const SENT_FILE_PREFIX = "已附上，会随这一轮的回复发出：";
export const MAX_SEND_BYTES = 30 * 1024 * 1024;

/**
 * 把一个文件随这一轮的回复发给对方（在哪条对话就发到哪：主人私聊、群、访客）。
 * 对外动作：这一轮沾了外部内容（比如群里别人的话）时要主人确认。
 */
export const sendFile: ToolDefinition<Static<typeof params>> = {
  tool: { name: "send_file", description: "把一个文件随这一轮的回复发给对方（发到这条对话所在的地方）。", parameters: params },
  idempotent: true,
  outbound: true,
  async execute({ path }, ctx) {
    try {
      const abs = await realpath(resolvePath(ctx.cwd, path));
      const s = await stat(abs);
      if (!s.isFile()) return fail(`${path} 不是文件`);
      if (s.size > MAX_SEND_BYTES) return fail(`${basename(abs)} 有 ${Math.round(s.size / 1024 / 1024)}MB，超过 ${MAX_SEND_BYTES >> 20}MB 发不了`);
      return ok(`${SENT_FILE_PREFIX}${abs}`);
    } catch (err) {
      return fail(errText(err));
    }
  },
};
