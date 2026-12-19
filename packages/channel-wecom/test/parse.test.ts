import { describe, expect, it } from "vitest";
import { parseBody } from "../src/index.ts";

describe("parseBody", () => {
  it("text keeps the @botname (the model knows it is being addressed)", () => {
    expect(parseBody({ msgtype: "text", text: { content: "@助理 明天天气" } })).toEqual({ text: "@助理 明天天气", quote: undefined, media: [] });
  });

  it("voice arrives already transcribed", () => {
    expect(parseBody({ msgtype: "voice", voice: { content: "帮我订会议室" } }).text).toBe("帮我订会议室");
    expect(parseBody({ msgtype: "voice", voice: {} }).text).toBe("[语音]");
  });

  it("image / file / video become attachments with empty text; without a url they stay a placeholder", () => {
    expect(parseBody({ msgtype: "image", image: { url: "https://x.qq.com/a", aeskey: "k" } })).toEqual({ text: "", quote: undefined, media: [{ kind: "图片", url: "https://x.qq.com/a", aeskey: "k", name: "image.jpg" }] });
    expect(parseBody({ msgtype: "file", file: { url: "https://x.qq.com/f", filename: "发票.pdf" } }).media[0]).toMatchObject({ kind: "文件", name: "发票.pdf" });
    expect(parseBody({ msgtype: "video", video: { url: "https://x.qq.com/v" } }).media[0]).toMatchObject({ kind: "视频" });
    expect(parseBody({ msgtype: "image", image: {} })).toEqual({ text: "[图片]", quote: undefined, media: [] });
  });

  it("mixed: text parts joined, images as attachments; official msg_item and YOS's items both read", () => {
    const items = [{ msgtype: "text", text: { content: "@助理 看这张" } }, { msgtype: "image", image: { url: "https://x.qq.com/1", aeskey: "k" } }, { msgtype: "text", text: { content: "什么花" } }];
    for (const mixed of [{ msg_item: items }, { items }]) {
      const p = parseBody({ msgtype: "mixed", mixed });
      expect(p.text).toBe("@助理 看这张 什么花");
      expect(p.media).toHaveLength(1);
    }
  });

  it("quote: text given separately; a quoted image or file is downloaded too, with a placeholder in the quote text", () => {
    expect(parseBody({ msgtype: "text", text: { content: "改到周三" }, quote: { msgtype: "text", text: { content: "下周二开会" } } })).toMatchObject({ text: "改到周三", quote: "下周二开会", media: [] });
    const p = parseBody({ msgtype: "text", text: { content: "这是什么" }, quote: { msgtype: "file", file: { url: "https://x.qq.com/q", filename: "a.pdf" } } });
    expect(p.quote).toBe("[文件 a.pdf]");
    expect(p.media).toEqual([{ kind: "文件", url: "https://x.qq.com/q", aeskey: undefined, name: "quote-a.pdf" }]);
    const m = parseBody({ msgtype: "text", text: { content: "?" }, quote: { msgtype: "mixed", mixed: { msg_item: [{ msgtype: "text", text: { content: "图里" } }, { msgtype: "image", image: { url: "https://x.qq.com/i" } }] } } });
    expect(m.quote).toBe("图里 [图片]");
    expect(m.media).toHaveLength(1);
  });

  it("unknown types say what they are", () => {
    expect(parseBody({ msgtype: "location" }).text).toBe("[location]");
  });
});
