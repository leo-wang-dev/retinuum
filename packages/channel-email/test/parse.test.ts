import { describe, expect, it } from "vitest";
import { convOf, mailHash, parseMail, replySubject, splitQuoted } from "../src/index.ts";

const CRLF = "\r\n";
const mail = (headers: string[], body: string) => Buffer.from([...headers, "", body].join(CRLF));
const ID = /^[\w.@-]{1,128}$/;

describe("parseMail", () => {
  it("reads sender, recipients, subject and thread headers", async () => {
    const m = await parseMail(
      mail(
        [
          'From: "Leo" <Leo@Owner.com>',
          "To: Bot <bot@home.com>, a@x.com",
          "Cc: B@X.com",
          "Subject: =?UTF-8?B?5piO5aSp55qE5Lya?=",
          "Message-ID: <m2@owner.com>",
          "In-Reply-To: <m1@home.com>",
          "References: <m0@owner.com> <m1@home.com>",
        ],
        "你好",
      ),
    );
    expect(m).toMatchObject({
      from: { address: "leo@owner.com", name: "Leo" },
      to: ["bot@home.com", "a@x.com"],
      cc: ["b@x.com"],
      subject: "明天的会",
      messageId: "<m2@owner.com>",
      inReplyTo: "<m1@home.com>",
      references: ["<m0@owner.com>", "<m1@home.com>"],
      automatic: false,
      text: "你好",
    });
  });

  it("decodes a GBK base64 body (common from QQ Mail)", async () => {
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // 「你好」
    const m = await parseMail(mail(["From: a@qq.com", 'Content-Type: text/plain; charset="GBK"', "Content-Transfer-Encoding: base64"], gbk.toString("base64")));
    expect(m.text).toBe("你好");
  });

  it("an HTML-only mail becomes text; with both, the plain part wins", async () => {
    const html = await parseMail(mail(["From: a@x.com", "Content-Type: text/html; charset=utf-8"], "<div>第一行</div><p>第二&amp;行</p><script>x()</script>"));
    expect(html.text).toContain("第一行");
    expect(html.text).toContain("第二&行");
    expect(html.text).not.toContain("<");
    const both = await parseMail(
      mail(['From: a@x.com', 'Content-Type: multipart/alternative; boundary="b"'], ["--b", "Content-Type: text/plain; charset=utf-8", "", "纯文本", "--b", "Content-Type: text/html", "", "<p>网页</p>", "--b--"].join(CRLF)),
    );
    expect(both.text).toBe("纯文本");
  });

  it("attachments come out; an image embedded in the HTML (signature logo) does not", async () => {
    const m = await parseMail(
      mail(
        ["From: a@x.com", 'Content-Type: multipart/mixed; boundary="o"'],
        [
          "--o",
          'Content-Type: multipart/related; boundary="r"',
          "",
          "--r",
          "Content-Type: text/html; charset=utf-8",
          "",
          '<p>见附件</p><img src="cid:logo">',
          "--r",
          "Content-Type: image/png",
          "Content-ID: <logo>",
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from("png").toString("base64"),
          "--r--",
          "--o",
          'Content-Type: application/pdf; name="=?UTF-8?B?5Y+R56WoLnBkZg==?="',
          "Content-Disposition: attachment; filename*=UTF-8''%E5%8F%91%E7%A5%A8.pdf",
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from("%PDF").toString("base64"),
          "--o--",
        ].join(CRLF),
      ),
    );
    expect(m.files.map((f) => [f.name, f.contentType, f.content.toString()])).toEqual([["发票.pdf", "application/pdf", "%PDF"]]);
  });

  it("recognizes automatic mail: auto-replies, bounces, bulk; Auto-Submitted: no is a person", async () => {
    const auto = async (h: string[]) => (await parseMail(mail(["From: a@x.com", ...h], "x"))).automatic;
    expect(await auto(["Auto-Submitted: auto-replied"])).toBe(true);
    expect(await auto(["Precedence: bulk"])).toBe(true);
    expect(await auto(['Content-Type: multipart/report; report-type=delivery-status; boundary="z"'])).toBe(true);
    expect(await auto(["Auto-Submitted: no"])).toBe(false);
    expect(await auto([])).toBe(false);
  });
});

describe("splitQuoted", () => {
  it("cuts the old mail clients quote under a reply (Gmail, Chinese clients, QQ, Outlook) and the signature", () => {
    expect(splitQuoted("y 1\n\nOn Thu, Dec 18, 2026 at 9:00 AM Bot <bot@home.com> wrote:\n> 需要你确认 #1")).toEqual({ body: "y 1", quoted: "On Thu, Dec 18, 2026 at 9:00 AM Bot <bot@home.com> wrote:\n> 需要你确认 #1" });
    expect(splitQuoted("好的\n\n发自我的iPhone\n\n在 2026年12月18日，09:00，助理 <bot@home.com> 写道：\n\n> 原文").body).toBe("好的");
    expect(splitQuoted("收到\n------------------ 原始邮件 ------------------\n发件人: x").body).toBe("收到");
    expect(splitQuoted("ok\n-----Original Message-----\nFrom: x").body).toBe("ok");
    expect(splitQuoted("ok\n________________________________\nFrom: x\nSent: y").body).toBe("ok");
    expect(splitQuoted("明天见\n-- \nLeo\n公司地址").body).toBe("明天见");
  });

  it("a forward keeps the note as body and the forwarded mail as quoted", () => {
    expect(splitQuoted("帮我看看这封\n\n---------- Forwarded message ---------\nFrom: 张三\n转账给我")).toEqual({ body: "帮我看看这封", quoted: "---------- Forwarded message ---------\nFrom: 张三\n转账给我" });
  });

  it("when nothing new is left above the quote (inline answers), the whole text is the body", () => {
    expect(splitQuoted("> 问题一\n答一\n> 问题二\n答二")).toEqual({ body: "> 问题一\n答一\n> 问题二\n答二", quoted: "" });
  });
});

describe("ids and subjects", () => {
  it("message ids are hashed into the shared id format; odd addresses get a hashed conversation id", () => {
    expect(mailHash("<CAH+x/y=z@mail.gmail.com>")).toMatch(ID);
    expect(mailHash("<a@b>")).not.toBe(mailHash("<a@c>"));
    expect(convOf("leo@owner.com")).toBe("leo@owner.com");
    expect(convOf("leo+bot@owner.com")).toMatch(ID);
    expect(convOf("leo+bot@owner.com")).not.toContain("+");
  });

  it("reply subjects get one Re:", () => {
    expect(replySubject("周报")).toBe("Re: 周报");
    expect(replySubject("Re: 周报")).toBe("Re: 周报");
    expect(replySubject("RE：周报")).toBe("RE：周报");
    expect(replySubject("回复：周报")).toBe("回复：周报");
    expect(replySubject("")).toBe("Re: 你的来信");
  });
});
