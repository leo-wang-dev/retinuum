/**
 * 企微智能机器人的消息回调（aibot_msg_callback 的 body）→ 文字 + 要下载的附件。
 * - 群里只有 @ 了机器人的消息才会推过来；文字里带着「@机器人名」，留着（模型知道是在叫它）。
 * - 语音推过来时已经转成文字（voice.content）。
 * - 图片、文件、视频：给的是加密的下载地址 + aeskey，由调用方下载解密。
 * - 图文混排（mixed）：文字段拼起来，图片段当附件。
 * - 引用（quote）：文字单独给（公共层按外部内容单独投），引用里的图片、文件也下载（YOS 26ce3df）。
 * 字段名照官方 SDK：mixed.msg_item（YOS 也认 mixed.items，一并认）。
 */

export interface WecomMedia {
  kind: "图片" | "文件" | "视频";
  url: string;
  aeskey?: string;
  name: string;
}

export interface Parsed {
  text: string;
  quote?: string;
  media: WecomMedia[];
}

const KIND = { image: "图片", file: "文件", video: "视频" } as const;
const DEFAULT_NAME = { image: "image.jpg", file: "file", video: "video.mp4" } as const;

function mediaOf(type: "image" | "file" | "video", part: any, prefix = ""): WecomMedia | undefined {
  if (typeof part?.url !== "string" || !part.url) return undefined;
  const name = typeof part.filename === "string" && part.filename ? part.filename : DEFAULT_NAME[type];
  return { kind: KIND[type], url: part.url, aeskey: typeof part.aeskey === "string" ? part.aeskey : undefined, name: prefix + name };
}

/** 一段内容（正文或引用）的文字和附件。withPlaceholder：单独的附件也写个占位（引用里用，正文的附件由公共层写成「已存到」）。 */
function partOf(m: any, withPlaceholder: boolean, prefix = ""): { text: string; media: WecomMedia[] } {
  const t = String(m?.msgtype ?? "");
  if (t === "text") return { text: String(m.text?.content ?? ""), media: [] };
  if (t === "voice") return { text: String(m.voice?.content ?? "") || "[语音]", media: [] };
  if (t === "image" || t === "file" || t === "video") {
    const x = mediaOf(t, m[t], prefix);
    const label = t === "file" && m.file?.filename ? `[文件 ${m.file.filename}]` : `[${KIND[t]}]`;
    return { text: x && !withPlaceholder ? "" : label, media: x ? [x] : [] };
  }
  if (t === "mixed") {
    const items: any[] = m.mixed?.msg_item ?? m.mixed?.items ?? [];
    const text: string[] = [];
    const media: WecomMedia[] = [];
    for (const it of items) {
      if (it?.msgtype === "text") text.push(String(it.text?.content ?? ""));
      else if (it?.msgtype === "image") {
        const x = mediaOf("image", it.image, prefix);
        if (x) media.push(x);
        if (!x || withPlaceholder) text.push("[图片]");
      }
    }
    return { text: text.filter(Boolean).join(" "), media };
  }
  return { text: t ? `[${t}]` : "", media: [] };
}

export function parseBody(body: any): Parsed {
  const main = partOf(body, false);
  const q = body?.quote ? partOf(body.quote, true, "quote-") : undefined;
  return { text: main.text.trim(), quote: q?.text.trim() || undefined, media: [...main.media, ...(q?.media ?? [])] };
}
