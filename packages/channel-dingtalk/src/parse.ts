/**
 * 钉钉机器人消息（Stream 模式 /v1.0/im/bot/messages/get）→ 给模型看的文字和附件。
 * - 群里 @ 机器人：isInAtList（YOS 3095dbd），或 atUsers 里有机器人自己。
 * - 富文本 richText：文字拼起来，图片当附件；content 有时是 JSON 字符串（YOS parseContent）。
 * - 语音带钉钉自己的语音识别（recognition），留作文字，音频照样当附件。
 * - 引用：text.repliedMsg（YOS quotedMessage），单独给出，由公共层按外部内容投。
 * - 钉钉的会话 id、消息 id 是 base64（cid…==，带 + / =），公共层只认 [\w.@-]：用 encodeId 可逆地换掉。
 */

export interface DingTalkRobotMessage {
  msgId: string;
  msgtype: string;
  conversationId: string;
  /** "1" 单聊，"2" 群聊。 */
  conversationType: string;
  conversationTitle?: string;
  senderId?: string;
  /** 企业内的 userid；外部联系人没有。 */
  senderStaffId?: string;
  senderNick?: string;
  chatbotUserId?: string;
  isInAtList?: boolean;
  atUsers?: { dingtalkId?: string; staffId?: string }[];
  text?: { content?: string; isReplyMsg?: boolean; repliedMsg?: { msgType?: string; content?: unknown } };
  content?: unknown;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  robotCode?: string;
}

export interface DingTalkMedia {
  downloadCode: string;
  name: string;
  kind: "图片" | "文件" | "语音" | "视频";
}

export interface Parsed {
  text: string;
  mentioned: boolean;
  media: DingTalkMedia[];
  quote?: string;
}

const obj = (v: unknown): any => {
  if (v && typeof v === "object") return v;
  if (typeof v !== "string") return {};
  try {
    return JSON.parse(v) ?? {};
  } catch {
    return {};
  }
};
const code = (v: unknown) => (typeof v === "string" && /^[\w+/=-]{1,1000}$/.test(v) ? v : undefined);
const baseName = (v: unknown, dflt: string) => (typeof v === "string" && v ? v.split(/[\\/]/).pop()! : dflt) || dflt;

export function parseMessage(m: DingTalkRobotMessage): Parsed {
  const mentioned = m.isInAtList === true || (!!m.chatbotUserId && (m.atUsers ?? []).some((u) => u.dingtalkId === m.chatbotUserId));
  const c = obj(m.content);
  const media: DingTalkMedia[] = [];
  const add = (dc: unknown, name: string, kind: DingTalkMedia["kind"]) => {
    const d = code(dc);
    if (d) media.push({ downloadCode: d, name, kind });
  };
  let text = "";
  switch (m.msgtype) {
    case "text":
      text = m.text?.content ?? "";
      break;
    case "richText":
      for (const p of Array.isArray(c.richText) ? c.richText : []) {
        if (typeof p?.text === "string") text += p.text;
        else if (p?.type === "picture") add(p.downloadCode ?? p.pictureDownloadCode, "image.png", "图片");
      }
      break;
    case "picture":
      add(c.downloadCode ?? c.pictureDownloadCode, "image.png", "图片");
      break;
    case "file":
      add(c.downloadCode, baseName(c.fileName, "file"), "文件");
      break;
    case "audio":
      add(c.downloadCode, "audio.amr", "语音");
      if (typeof c.recognition === "string" && c.recognition.trim()) text = `[语音转文字] ${c.recognition.trim()}`;
      break;
    case "video":
      add(c.downloadCode, `video.${/^\w{1,8}$/.test(c.videoType ?? "") ? c.videoType : "mp4"}`, "视频");
      break;
    default:
      text = `[${m.msgtype || "unknown"}]`;
  }
  const r = m.text?.repliedMsg;
  return { text: text.trim(), mentioned, media, quote: r ? quoteText(r) || undefined : undefined };
}

function quoteText(r: { msgType?: string; content?: unknown }): string {
  const c = obj(r.content);
  switch (r.msgType) {
    case "text":
      return String(c.text ?? c.content ?? "");
    case "richText":
      return (Array.isArray(c.richText) ? c.richText : []).map((p: any) => (typeof p?.text === "string" ? p.text : p?.type === "picture" ? "[图片]" : "")).join("");
    case "picture":
      return "[图片]";
    case "file":
      return `[文件 ${c.fileName ?? ""}]`.replace(" ]", "]");
    case "audio":
      return "[语音]";
    case "video":
      return "[视频]";
    default:
      return `[${r.msgType ?? "消息"}]`;
  }
}

/** 任意 id → 只含 [\w.@-] 的 id，可逆（@ 后跟两位十六进制是转义）。 */
export const encodeId = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, (ch) => [...Buffer.from(ch)].map((b) => "@" + b.toString(16).padStart(2, "0")).join(""));
export const decodeId = (s: string) => decodeURIComponent(s.replace(/@/g, "%"));
