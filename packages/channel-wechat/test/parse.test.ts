import { describe, expect, it } from "vitest";
import { parseMessage } from "../src/parse.ts";

const text = (t: string, extra: object = {}) => ({ type: 1, text_item: { text: t }, ...extra });
const msg = (o: object) => ({ message_id: 7, seq: 3, from_user_id: "u1@im.wechat", message_type: 1, message_state: 2, context_token: "ctx", item_list: [text("你好")], ...o });

describe("parse wechat message", () => {
  it("text message: id, sender, text, context token", () => {
    expect(parseMessage(msg({}))).toMatchObject({ messageId: "7", from: "u1@im.wechat", text: "你好", contextToken: "ctx", seq: 3, media: [] });
    // 没有 message_id 时用 seq
    expect(parseMessage(msg({ message_id: undefined }))!.messageId).toBe("3");
  });

  it("skips the bot's own messages (message_type 2), unfinished ones, group messages, and ones without sender or id", () => {
    expect(parseMessage(msg({ message_type: 2 }))).toBeUndefined();
    expect(parseMessage(msg({ message_state: 1 }))).toBeUndefined();
    expect(parseMessage(msg({ group_id: "g1" }))).toBeUndefined();
    expect(parseMessage(msg({ from_user_id: "" }))).toBeUndefined();
    expect(parseMessage(msg({ message_id: undefined, seq: undefined }))).toBeUndefined();
  });

  it("voice with recognised text becomes text; voice without text is a file to download", () => {
    expect(parseMessage(msg({ item_list: [{ type: 3, voice_item: { text: "语音转的字", media: { encrypt_query_param: "p", aes_key: "k" } } }] }))).toMatchObject({ text: "语音转的字", media: [] });
    const v = parseMessage(msg({ item_list: [{ type: 3, voice_item: { media: { encrypt_query_param: "p", aes_key: "k" } } }] }))!;
    expect(v.text).toBe("");
    expect(v.media).toEqual([{ kind: "语音", name: "voice.silk", media: { param: "p", url: undefined, aesKey: "k", aesHex: undefined } }]);
  });

  it("images, files and videos become attachments; a file keeps its name; ones without a download address are skipped", () => {
    const m = parseMessage(
      msg({
        item_list: [
          text("看看"),
          { type: 2, image_item: { aeskey: "00ff", media: { encrypt_query_param: "pi" } } },
          { type: 4, file_item: { file_name: "报价.xlsx", media: { full_url: "https://x.qq.com/f", aes_key: "k" } } },
          { type: 5, video_item: { media: { encrypt_query_param: "pv", aes_key: "k" } } },
          { type: 4, file_item: { file_name: "坏的.pdf", media: {} } },
        ],
      }),
    )!;
    expect(m.text).toBe("看看");
    expect(m.media.map((x) => [x.kind, x.name])).toEqual([
      ["图片", "image.jpg"],
      ["文件", "报价.xlsx"],
      ["视频", "video.mp4"],
    ]);
    expect(m.media[0]!.media.aesHex).toBe("00ff");
  });

  it("a quoted message becomes the quote (title and text); a quoted image becomes an attachment", () => {
    expect(parseMessage(msg({ item_list: [text("改到周三", { ref_msg: { title: "张三", message_item: text("下周二开会") } })] }))).toMatchObject({ text: "改到周三", quote: "张三 | 下周二开会" });
    const q = parseMessage(msg({ item_list: [text("这张图", { ref_msg: { message_item: { type: 2, image_item: { media: { encrypt_query_param: "pi" } } } } })] }))!;
    expect(q.quote).toBeUndefined();
    expect(q.media).toHaveLength(1);
  });
});
