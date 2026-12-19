/**
 * iLink 消息 → 文字、引用和附件（照 YOS plugins/lib/wechat/inbound-media.mjs 的认法）。
 * item_list 里 type：1 文字、2 图片、3 语音、4 文件、5 视频；引用在文字项的 ref_msg 上。
 */
import type { WechatMedia } from "./api.ts";

export interface ParsedMessage {
  messageId: string;
  from: string;
  text: string;
  quote?: string;
  media: { kind: "图片" | "文件" | "语音" | "视频"; name: string; media: WechatMedia }[];
  contextToken?: string;
  seq?: number;
}

const mediaOf = (m: any, aesHex?: string): WechatMedia | undefined =>
  m?.encrypt_query_param || m?.full_url ? { param: m.encrypt_query_param || undefined, url: m.full_url || undefined, aesKey: m.aes_key || undefined, aesHex: aesHex || undefined } : undefined;

function attachment(item: any): ParsedMessage["media"][number] | undefined {
  if (item?.type === 2) {
    // 图片可以没有 key：那是 CDN 上的明文图，下载后照原样存（YOS inbound-media 同样）
    const media = mediaOf(item.image_item?.media, item.image_item?.aeskey);
    return media && { kind: "图片", name: "image.jpg", media };
  }
  if (item?.type === 4) {
    const media = mediaOf(item.file_item?.media);
    return media?.aesKey ? { kind: "文件", name: String(item.file_item.file_name || "file"), media } : undefined;
  }
  if (item?.type === 5) {
    const media = mediaOf(item.video_item?.media);
    return media?.aesKey ? { kind: "视频", name: "video.mp4", media } : undefined;
  }
  if (item?.type === 3 && !item.voice_item?.text) {
    const media = mediaOf(item.voice_item?.media);
    return media?.aesKey ? { kind: "语音", name: "voice.silk", media } : undefined;
  }
  return undefined;
}

const textOf = (item: any): string => (item?.type === 1 ? String(item.text_item?.text ?? "") : item?.type === 3 ? String(item.voice_item?.text ?? "") : "");

/** 解析一条消息；自己发的、没发完的、群里的、缺发送人或编号的返回 undefined（不处理）。 */
export function parseMessage(m: any): ParsedMessage | undefined {
  if (!m || m.message_type === 2) return undefined; // 2 = 机器人自己发出去的
  if (m.message_state !== undefined && m.message_state !== 2) return undefined; // 还没发完的中间态
  if (m.group_id) return undefined; // 群消息：协议里没有回到群里的办法
  const messageId = String(m.message_id ?? m.seq ?? "");
  const from = String(m.from_user_id ?? "");
  if (!messageId || !from) return undefined;
  const items: any[] = Array.isArray(m.item_list) ? m.item_list : [];
  const text = items.map(textOf).find(Boolean) ?? "";
  const media = items.map(attachment).filter((x) => !!x);
  let quote: string | undefined;
  for (const item of items) {
    const ref = item?.type === 1 ? item.ref_msg : undefined;
    if (!ref) continue;
    const a = attachment(ref.message_item);
    if (a) media.push(a);
    else quote = [ref.title, textOf(ref.message_item)].filter(Boolean).join(" | ") || undefined;
  }
  return { messageId, from, text, quote, media: media.slice(0, 20), contextToken: m.context_token || undefined, seq: Number.isFinite(Number(m.seq)) ? Number(m.seq) : undefined };
}
