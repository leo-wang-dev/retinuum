import { describe, expect, it } from "vitest";
import { parseMessage, type FeishuMessage } from "../src/parse.ts";

const bot = { openId: "ou_bot", appId: "cli_app" };
const msg = (m: Partial<FeishuMessage>): FeishuMessage => ({ message_id: "om_1", chat_id: "oc_1", chat_type: "group", message_type: "text", content: "{}", ...m });

describe("parseMessage", () => {
  it("text: @ placeholders become @name (not removed), and a bot mention is noticed", () => {
    const p = parseMessage(msg({ content: JSON.stringify({ text: "@_user_1 帮我看下 @_user_2 的报告" }), mentions: [{ key: "@_user_1", name: "小助理", id: { open_id: "ou_bot" } }, { key: "@_user_2", name: "张三", id: { open_id: "ou_zs" } }] }), bot);
    expect(p.text).toBe("@小助理 帮我看下 @张三 的报告");
    expect(p.mentioned).toBe(true);
  });

  it("a bot mention can arrive with the app id instead of the open id; @all counts; others don't", () => {
    expect(parseMessage(msg({ content: '{"text":"@_user_1 hi"}', mentions: [{ key: "@_user_1", name: "bot", id: { app_id: "cli_app" } }] }), bot).mentioned).toBe(true);
    expect(parseMessage(msg({ content: '{"text":"@_all 开会"}', mentions: [{ key: "@_all", name: "所有人" }] }), bot).mentioned).toBe(true);
    expect(parseMessage(msg({ content: '{"text":"@_user_1 hi"}', mentions: [{ key: "@_user_1", name: "张三", id: { open_id: "ou_zs" } }] }), bot).mentioned).toBe(false);
  });

  it("post: title and paragraphs, one per line; content_v2 is parsed once, not twice", () => {
    const post = { title: "周报", content: [[{ tag: "text", text: "本周" }, { tag: "a", text: "链接", href: "x" }], [{ tag: "img", image_key: "k" }]] };
    expect(parseMessage(msg({ message_type: "post", content: JSON.stringify(post) }), bot).text).toBe("周报\n本周链接\n[图片]");
    const both = { ...post, content_v2: post };
    expect(parseMessage(msg({ message_type: "post", content: JSON.stringify(both) }), bot).text).toBe("周报\n本周链接\n[图片]");
  });

  it("a card's text is read out; a new-format card placeholder asks for the raw card", () => {
    const card = { elements: [{ tag: "div", text: { tag: "lark_md", content: "**审批通过**" } }] };
    expect(parseMessage(msg({ message_type: "interactive", content: JSON.stringify(card) }), bot)).toMatchObject({ text: "**审批通过**", needsRawCard: false });
    const placeholder = { elements: [[{ tag: "text", text: "请升级至最新版本客户端，以查看内容" }]] };
    expect(parseMessage(msg({ message_type: "interactive", content: JSON.stringify(placeholder) }), bot).needsRawCard).toBe(true);
    // 重取到的 raw 卡片：json_card 是字符串
    const raw = { json_card: JSON.stringify({ body: { elements: [{ tag: "markdown", content: "新卡片正文" }] } }) };
    expect(parseMessage(msg({ message_type: "interactive", content: JSON.stringify(raw) }), bot).text).toBe("新卡片正文");
  });

  it("attachments are listed for download (a post's image once, not twice); other types become placeholders; bad JSON does not throw", () => {
    expect(parseMessage(msg({ message_type: "image", content: '{"image_key":"img_1"}' }), bot)).toMatchObject({ text: "", media: [{ type: "image", key: "img_1", kind: "图片" }] });
    expect(parseMessage(msg({ message_type: "file", content: '{"file_key":"f_1","file_name":"合同.pdf"}' }), bot).media).toEqual([{ type: "file", key: "f_1", name: "合同.pdf", kind: "文件" }]);
    expect(parseMessage(msg({ message_type: "audio", content: '{"file_key":"f_2"}' }), bot).media[0]).toMatchObject({ type: "file", kind: "语音" });
    const img = { tag: "img", image_key: "img_2" };
    const post = parseMessage(msg({ message_type: "post", content: JSON.stringify({ content: [[img]], content_v2: { content: [[img]] } }) }), bot);
    expect(post.media).toHaveLength(1);
    expect(parseMessage(msg({ message_type: "image", content: '{"image_key":"../x"}' }), bot).media).toEqual([]); // key 不对不下载
    expect(parseMessage(msg({ content: JSON.stringify({ text: "@_user_1 和 @_user_10" }), mentions: [{ key: "@_user_1", name: "甲" }, { key: "@_user_10", name: "乙" }] }), bot).text).toBe("@甲 和 @乙");
    expect(parseMessage(msg({ message_type: "merge_forward", content: "{}" }), bot).text).toBe("[合并转发的聊天记录]");
    expect(parseMessage(msg({ message_type: "text", content: "not json" }), bot).text).toBe("");
  });
});
