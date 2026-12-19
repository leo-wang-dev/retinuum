import { describe, expect, it } from "vitest";
import { decodeId, encodeId, parseMessage, type DingTalkRobotMessage } from "../src/parse.ts";

const base = { msgId: "msg1", conversationId: "cid1", conversationType: "1", chatbotUserId: "$:LWCP_v1:$bot" } as const;
const msg = (o: Partial<DingTalkRobotMessage>): DingTalkRobotMessage => ({ ...base, msgtype: "text", ...o });

describe("dingtalk parse", () => {
  it("text: trims the leading space DingTalk leaves where the @bot was", () => {
    expect(parseMessage(msg({ text: { content: " 明天天气？" } }))).toMatchObject({ text: "明天天气？", media: [] });
  });

  it("group @: isInAtList, or the bot listed in atUsers", () => {
    expect(parseMessage(msg({ conversationType: "2", isInAtList: true, text: { content: "hi" } })).mentioned).toBe(true);
    expect(parseMessage(msg({ conversationType: "2", atUsers: [{ dingtalkId: "$:LWCP_v1:$bot" }], text: { content: "hi" } })).mentioned).toBe(true);
    expect(parseMessage(msg({ conversationType: "2", atUsers: [{ dingtalkId: "$:LWCP_v1:$other" }], text: { content: "hi" } })).mentioned).toBe(false);
  });

  it("rich text: text pieces joined, pictures become attachments (content may arrive as a JSON string)", () => {
    const p = parseMessage(msg({ msgtype: "richText", content: JSON.stringify({ richText: [{ text: "看这张" }, { type: "picture", downloadCode: "dc_pic", pictureDownloadCode: "x" }, { text: "\n还有这张" }, { type: "picture", downloadCode: "dc_pic2" }] }) }));
    expect(p.text).toBe("看这张\n还有这张");
    expect(p.media).toEqual([
      { downloadCode: "dc_pic", name: "image.png", kind: "图片" },
      { downloadCode: "dc_pic2", name: "image.png", kind: "图片" },
    ]);
  });

  it("picture, file, video: a single attachment and no text", () => {
    expect(parseMessage(msg({ msgtype: "picture", content: { downloadCode: "dc1" } }))).toMatchObject({ text: "", media: [{ downloadCode: "dc1", kind: "图片" }] });
    expect(parseMessage(msg({ msgtype: "file", content: { downloadCode: "dc2", fileName: "发票.pdf" } }))).toMatchObject({ text: "", media: [{ downloadCode: "dc2", name: "发票.pdf", kind: "文件" }] });
    expect(parseMessage(msg({ msgtype: "video", content: { downloadCode: "dc3", videoType: "mp4" } }))).toMatchObject({ media: [{ name: "video.mp4", kind: "视频" }] });
  });

  it("audio: DingTalk's own speech recognition is kept as the text, the audio is still an attachment", () => {
    expect(parseMessage(msg({ msgtype: "audio", content: { downloadCode: "dc4", recognition: "明早八点叫我" } }))).toMatchObject({ text: "[语音转文字] 明早八点叫我", media: [{ downloadCode: "dc4", kind: "语音" }] });
  });

  it("a quoted (replied-to) message comes back separately, text or a placeholder", () => {
    const p = parseMessage(msg({ text: { content: "改到周三", isReplyMsg: true, repliedMsg: { msgType: "text", content: { text: "下周二开会" } } } }));
    expect(p).toMatchObject({ text: "改到周三", quote: "下周二开会" });
    expect(parseMessage(msg({ text: { content: "这张", isReplyMsg: true, repliedMsg: { msgType: "picture", content: { downloadCode: "x" } } } })).quote).toBe("[图片]");
    expect(parseMessage(msg({ text: { content: "这段", isReplyMsg: true, repliedMsg: { msgType: "richText", content: { richText: [{ text: "原话" }, { type: "picture" }] } } } })).quote).toBe("原话[图片]");
  });

  it("unknown types become a placeholder; a bad download code is not taken", () => {
    expect(parseMessage(msg({ msgtype: "interactiveCard" })).text).toBe("[interactiveCard]");
    expect(parseMessage(msg({ msgtype: "picture", content: { downloadCode: "../../etc" } })).media).toEqual([]);
  });

  it("ids with base64 characters (cid…==, + and /) round-trip into the shared layer's safe id alphabet", () => {
    for (const raw of ["cidAbc+x/Y9==", "msg0d8Ka5ywjbVnwvbMHBRpiA==", "manager4220", "张三-01", "a@b%c"]) {
      const e = encodeId(raw);
      expect(e).toMatch(/^[\w.@-]+$/);
      expect(decodeId(e)).toBe(raw);
    }
    expect(encodeId("a+b")).not.toBe(encodeId("a-b"));
    expect(encodeId("cid123")).toBe("cid123"); // plain ids stay readable
  });
});
