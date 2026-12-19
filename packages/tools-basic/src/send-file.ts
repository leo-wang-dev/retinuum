import { constants } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import { errText, fail, ok, openFile, resolvePath } from "./util.ts";

const params = obj({ path: str({ description: "要发的文件路径，相对路径按工作目录解析" }) });

/** 结果里这一行后面是文件的绝对路径：一轮结束时 Home 据此把文件交给渠道。 */
export const SENT_FILE_PREFIX = "已附上，会随这一轮的回复发出：";
export const MAX_SEND_BYTES = 30 * 1024 * 1024;

/**
 * 把一个文件随这一轮的回复发给对方（在哪条对话就发到哪：主人私聊、群、访客）。
 * 对外动作：这一轮沾了外部内容（比如群里别人的话）时要主人确认。
 */
export function sendFileTool(o: { pinned?: boolean } = {}): ToolDefinition<Static<typeof params>> {
  return {
    tool: { name: "send_file", description: "把一个文件随这一轮的回复发给对方（发到这条对话所在的地方）。", parameters: params },
    idempotent: true,
    outbound: true,
    async execute({ path }, ctx) {
      try {
        // pinned（非主人的线）：path 是 confine 给的真实路径，不再解析；打开时路径里不许有符号链接，查的就是打开的这个
        const abs = o.pinned ? path : await realpath(resolvePath(ctx.cwd, path));
        const fh = await openFile(abs, constants.O_RDONLY | constants.O_NONBLOCK, o.pinned); // NONBLOCK：管道也不卡住
        const s = await fh.stat().finally(() => fh.close());
        if (!s.isFile()) return fail(`${path} 不是文件`);
        if (s.size > MAX_SEND_BYTES) return fail(`${basename(abs)} 有 ${Math.round(s.size / 1024 / 1024)}MB，超过 ${MAX_SEND_BYTES >> 20}MB 发不了`);
        return ok(`${SENT_FILE_PREFIX}${abs}`);
      } catch (err) {
        return fail(errText(err));
      }
    },
  };
}

export const sendFile = sendFileTool();
