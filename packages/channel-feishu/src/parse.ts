/**
 * 飞书消息 → 给模型看的文字。规则来自 YOS 飞书连接器踩过的坑：
 * - @ 占位符（@_user_1）换成 @名字，不删：删了模型不知道是在叫它（YOS :1402）。
 * - 机器人被 @：mentions 里的 id 可能是 open_id，也可能是 app_id（YOS :1125）；@所有人也算。
 * - post 同时带 content 和 content_v2：只解析一份（YOS 47417b7，同一张图算了两遍）。
 * - 新格式卡片收到的是「请升级至最新版本客户端」占位：要按 raw_card_content 重新取（YOS bc98557），由调用方去取。
 * - 附件（图片、文件、语音、视频、post 里的图）列出来，由调用方按 messages/resources 下载；post 只走一份，同一张图不算两遍。
 */

/** 一个附件：type 是 resources 接口的 type（image 或 file）。 */
export interface FeishuMedia {
  type: "image" | "file";
  key: string;
  name: string;
  kind: "图片" | "文件" | "语音" | "视频";
}

export interface FeishuMention {
  key: string;
  name: string;
  id?: { open_id?: string; user_id?: string; app_id?: string };
}

export interface FeishuMessage {
  message_id: string;
  chat_id: string;
  chat_type: "p2p" | "group" | string;
  message_type: string;
  content: string;
  parent_id?: string;
  create_time?: string;
  mentions?: FeishuMention[];
}

export interface Parsed {
  text: string;
  /** 机器人被 @ 了（或 @所有人）。 */
  mentioned: boolean;
  /** 是新格式卡片的占位：调用方要按 raw_card_content 重取再解析。 */
  needsRawCard: boolean;
  media: FeishuMedia[];
}

export const CARD_PLACEHOLDER = /请升级至最新版本客户端/;

export function parseMessage(m: FeishuMessage, bot: { openId?: string; appId?: string }): Parsed {
  const mentions = m.mentions ?? [];
  const mentioned = mentions.some((x) => x.key === "@_all" || [x.id?.open_id, x.id?.user_id, x.id?.app_id].some((id) => id && (id === bot.openId || id === bot.appId)));
  let body: unknown;
  try {
    body = JSON.parse(m.content);
  } catch {
    body = {};
  }
  const media = mediaOf(m.message_type, body);
  // 单独一个附件的消息：文字留空，附件由调用方下载后写成「[图片 …，已存到 …]」
  let text = media.length && ["image", "file", "audio", "media"].includes(m.message_type) ? "" : contentText(m.message_type, body);
  // @_user_1 不能把 @_user_10 的开头也换掉
  for (const x of mentions) text = text.replace(new RegExp(x.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?!\\d)", "g"), () => `@${x.name}`);
  const needsRawCard = m.message_type === "interactive" && CARD_PLACEHOLDER.test(text);
  return { text: text.trim(), mentioned, needsRawCard, media };
}

function mediaOf(type: string, body: any): FeishuMedia[] {
  const k = (v: unknown) => (typeof v === "string" && /^[\w-]{1,200}$/.test(v) ? v : undefined);
  if (type === "image" && k(body?.image_key)) return [{ type: "image", key: body.image_key, name: "image.png", kind: "图片" }];
  if (type === "file" && k(body?.file_key)) return [{ type: "file", key: body.file_key, name: String(body.file_name ?? "file"), kind: "文件" }];
  if (type === "audio" && k(body?.file_key)) return [{ type: "file", key: body.file_key, name: "audio.opus", kind: "语音" }];
  if (type === "media" && k(body?.file_key)) return [{ type: "file", key: body.file_key, name: String(body.file_name ?? "video.mp4"), kind: "视频" }];
  if (type !== "post") return [];
  const out: FeishuMedia[] = [];
  const seen = new Set<string>();
  const walk = (n: any): void => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.tag === "img" && k(n.image_key) && !seen.has(n.image_key)) {
      seen.add(n.image_key);
      out.push({ type: "image", key: n.image_key, name: "image.png", kind: "图片" });
    } else if ((n.tag === "file" || n.tag === "media") && k(n.file_key) && !seen.has(n.file_key)) {
      seen.add(n.file_key);
      out.push({ type: "file", key: n.file_key, name: String(n.file_name ?? "file"), kind: n.tag === "media" ? "视频" : "文件" });
    }
    for (const v of Object.values(n)) if (typeof v === "object") walk(v);
  };
  walk(body?.content_v2 ?? body);
  return out;
}

/** 各类型消息的文字；图片、文件等先用占位（这一块不下载附件）。 */
export function contentText(type: string, body: any): string {
  switch (type) {
    case "text":
      return String(body?.text ?? "");
    case "post":
    case "interactive":
      return richText(body?.json_card ? safeJson(body.json_card) : (body?.content_v2 ?? body));
    case "image":
      return "[图片]";
    case "file":
      return `[文件 ${body?.file_name ?? ""}]`.replace(" ]", "]");
    case "audio":
      return "[语音]";
    case "media":
      return "[视频]";
    case "sticker":
      return "[表情]";
    case "merge_forward":
      return "[合并转发的聊天记录]";
    case "share_chat":
      return "[分享的群]";
    case "share_user":
      return "[分享的联系人]";
    default:
      return `[${type}]`;
  }
}

const safeJson = (s: unknown) => {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};

/** post / 卡片：走一遍树，收集文字。标题单独一行；br 换行；图片、文件用占位。 */
function richText(node: any): string {
  const out: string[] = [];
  const walk = (n: any): void => {
    if (n == null) return;
    if (typeof n === "string") return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (typeof n !== "object") return;
    if (n.tag === "br") out.push("\n");
    else if (n.tag === "img") out.push("[图片]");
    else if (n.tag === "media" || n.tag === "file") out.push("[文件]");
    else if (n.tag === "at") out.push(`@${n.user_name ?? n.name ?? ""}`);
    else if (typeof n.text === "string") out.push(n.text);
    else if ((n.tag === "lark_md" || n.tag === "plain_text" || n.tag === "markdown") && typeof (n.content ?? n.property?.content) === "string") out.push(n.content ?? n.property.content);
    for (const v of Object.values(n)) if (typeof v === "object") walk(v);
  };
  // post：{title, content: [[段落里的元素…], …]}，每段一行
  if (node && Array.isArray(node.content) && node.content.every(Array.isArray)) {
    const lines = node.content.map((para: any[]) => {
      out.length = 0;
      walk(para);
      return out.join("");
    });
    return [node.title, ...lines].filter((x) => x).join("\n");
  }
  if (node?.title && typeof node.title === "string") out.push(node.title + "\n");
  walk(node?.title && typeof node.title === "string" ? { ...node, title: undefined } : node);
  return out.join("").replace(/\n{3,}/g, "\n\n");
}
