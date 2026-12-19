/**
 * WorkTool 传输（安卓手机上的 RPA，云端把消息回调过来）。字段契约同 YOS（V1 skills/worktool）：
 * spoken rawSpoken receivedName groupName atMe textType roomType messageId fileBase64|image。
 *
 * 实测的坑（YOS 设计文档 2026-11-25 星云篇 §1、各修复提交）：
 * - 只有群名没有群 id：会话 id 用群名的哈希（会话 id 只能是字母数字），群名记在 <data>/worktool/groups.json，发消息按群名发。
 *   同名的两个群分不开（WorkTool 自己也是按群名发），要求群名唯一。
 * - atMe 实际上恒为 false：按 rawSpoken 里有没有「@本号昵称」认。
 * - 回调常常不带 messageId，而且快速连发时会复用同一个：有 id 按「id+类型+内容」，没 id 只挡 15 秒内同群同人同内容的重投
 *   （YOS eca7d7a：只按内容去重会把同一个人后来再说的「好的」永久吞掉）。15 秒按上次收下的时间往后算（滑动窗口），
 *   不按固定 15 秒格子：隔 1 秒的重投跨过格子边界也挡得住。
 * - 语音先回调一条空转写、文字稍后另一条到：空的忽略。
 * - 手机状态事件（带 type、没有消息字段）不是聊天消息。
 * - 不发文件：发文件的指令（type 218）只带 fileUrl，由手机自己去下载，地址必须公网能访问。
 *   YOS 是把文件复制进一个静态目录、拼上 WORKTOOL_PUBLIC_BASE（另外架的公网文件服务）。Retinuum 没有这样的服务，
 *   也不该让回调服务对外放文件（链接谁拿到都能下）：sender 不给 sendFile，公共渠道层在回复里说一声发不了。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GroupMessage, GroupSender } from "./connector.ts";

export interface WorkToolCallback {
  spoken?: unknown;
  rawSpoken?: unknown;
  receivedName?: unknown;
  groupName?: unknown;
  atMe?: unknown;
  textType?: unknown;
  roomType?: unknown;
  messageId?: unknown;
  fileBase64?: unknown;
  image?: unknown;
  type?: unknown;
}

// textType：2 图片 3 语音 5 视频 7 小程序 8 链接 9 文件 13 聊天记录
const LABELS: Record<string, string> = { "3": "[语音]", "5": "[视频]", "7": "[小程序]", "8": "[链接]", "9": "[文件]", "13": "[聊天记录]" };
const DIRECT = new Set(["2", "4"]); // roomType：1 外部群 2 外部联系人 3 内部群 4 内部联系人
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** 存图后缀按字节头认（WorkTool 发来的多是 JPEG）。 */
export function imageExt(b: Buffer): string {
  if (b[0] === 0xff && b[1] === 0xd8) return ".jpg";
  if (b.subarray(0, 4).toString("hex") === "89504e47") return ".png";
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (b.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  return ".png";
}

export function createWorkTool(o: { api: string; robotId: string; robotName?: string; data: string; fetch?: typeof fetch; now?: () => number }) {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const file = join(o.data, "worktool", "groups.json");
  const names: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const token = o.robotName ? `@${o.robotName}` : "";
  // 没 messageId 的消息：同群同人同内容 → 上次收下的时间（只在内存里）
  const recent = new Map<string, number>();
  const WINDOW = 15_000;

  const conversationOf = (groupName: string) => {
    const id = `g${sha1(groupName).slice(0, 16)}`;
    if (names[id] !== groupName) {
      names[id] = groupName;
      mkdirSync(join(o.data, "worktool"), { recursive: true });
      writeFileSync(file, JSON.stringify(names, null, 1));
    }
    return id;
  };

  /** 回调 → 群消息；不是要处理的群消息返回 undefined。 */
  function parse(raw: WorkToolCallback): GroupMessage | undefined {
    if (!raw || typeof raw !== "object") return;
    if (raw.type !== undefined && raw.spoken === undefined && raw.rawSpoken === undefined && raw.groupName === undefined && raw.receivedName === undefined) return;
    if (DIRECT.has(str(raw.roomType))) return; // 私聊这一期不回
    const groupName = str(raw.groupName).trim();
    // 没有群名就分不清是哪个群（所有无名群会串到一起），宁可丢
    if (!groupName) return;
    const sender = str(raw.receivedName).trim();
    if (!sender || (o.robotName && sender === o.robotName)) return; // 本号自己发的
    const textType = str(raw.textType) || "1";
    const spoken = str(raw.spoken).trim();
    const rawSpoken = str(raw.rawSpoken);
    if (textType === "3" && !spoken) return;
    const b64 = str(raw.fileBase64) || str(raw.image);
    const image = textType === "2" && b64 ? Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ""), "base64") : undefined;
    const mentioned = str(raw.atMe).toLowerCase() === "true" || (!!token && rawSpoken.includes(token));
    const strip = (s: string) => (token ? s.split(token).join("").trim() : s.trim());
    const text = strip(spoken) || strip(rawSpoken) || (image ? "" : (LABELS[textType] ?? ""));
    if (!text && !image && !mentioned) return;
    const conversation = conversationOf(groupName);
    const body = sha1(b64 || spoken || rawSpoken || textType);
    const mid = str(raw.messageId);
    let key = `${mid}|${textType}|${body}`;
    if (!mid) {
      const t = now();
      const same = `${conversation}|${sender}|${textType}|${body}`;
      const last = recent.get(same);
      if (last !== undefined && t - last < WINDOW) return; // 15 秒内的重投
      recent.set(same, t);
      if (recent.size > 1000) for (const [k, v] of recent) if (t - v >= WINDOW) recent.delete(k);
      key = `${same}|${t}`;
    }
    return {
      conversation,
      messageId: `w${sha1(key).slice(0, 20)}`,
      sender,
      senderName: sender,
      text,
      mentioned,
      at: sender,
      files: image ? [{ name: `image${imageExt(image)}`, kind: "图片", save: (dest: string) => writeFile(dest, image) }] : undefined,
    };
  }

  const sender: GroupSender = {
    async send(conversation, text, at) {
      const groupName = names[conversation];
      if (!groupName) throw new Error(`不知道群 ${conversation} 叫什么`);
      const payload = { socketType: 2, list: [{ type: 203, titleList: [groupName], receivedContent: text, atList: at ? [at] : [] }] };
      const r = await f(`${o.api}?robotId=${encodeURIComponent(o.robotId)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await r.text();
      let code: unknown;
      try {
        code = JSON.parse(body).code;
      } catch {}
      if (!r.ok || code !== 200) throw new Error(`WorkTool 发送失败：HTTP ${r.status} ${body.slice(0, 200)}`);
    },
  };

  return { parse, sender };
}
