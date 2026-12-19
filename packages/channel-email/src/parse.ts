/**
 * 原始邮件 → 文字。编码（GBK、quoted-printable、base64）、HTML 转文字、附件都交给 mailparser（MIT）；
 * 这里只管：引用的旧信切出去、认出自动发的信、会话 id 和消息编号。
 */
import { createHash } from "node:crypto";
import { simpleParser, type AddressObject } from "mailparser";

export interface MailFile {
  name: string;
  contentType: string;
  content: Buffer;
}

export interface Mail {
  /** 原始 Message-ID（带尖括号）；没有时为空。 */
  messageId: string;
  inReplyTo: string;
  references: string[];
  subject: string;
  from: { address: string; name: string };
  /** 收件人、抄送（小写地址），分开放：认主人时要看签名签的是哪个。 */
  to: string[];
  cc: string[];
  /** 自动发的信（自动回复、退信、群发）：不回，免得两个自动程序互相回个没完（RFC 3834）。 */
  automatic: boolean;
  text: string;
  files: MailFile[];
}

const ID = /^[\w.@-]{1,128}$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** 消息编号：原始 Message-ID 什么字符都可能有，取哈希。 */
export const mailHash = (s: string) => sha(s).slice(0, 32);
/** 会话 id / 发信人 id：地址本身合规就用地址，否则（带 + 之类）用哈希。 */
export const convOf = (address: string) => (ID.test(address) ? address : `x${sha(address).slice(0, 24)}`);

const addresses = (a: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(a) ? a : a ? [a] : []).flatMap((o) => o.value).flatMap((v) => (v.group ? v.group : [v])).map((v) => (v.address ?? "").toLowerCase()).filter(Boolean);

export async function parseMail(raw: Buffer): Promise<Mail> {
  const p = await simpleParser(raw, { skipTextToHtml: true, skipImageLinks: true });
  const h = (name: string) => {
    const v = p.headers.get(name);
    return typeof v === "string" ? v.trim().toLowerCase() : v && typeof v === "object" && "value" in v ? String(v.value).toLowerCase() : "";
  };
  const auto = h("auto-submitted");
  const automatic = (!!auto && auto !== "no") || ["bulk", "junk", "list"].includes(h("precedence")) || h("content-type") === "multipart/report";
  const first = p.from?.value[0];
  const refs = Array.isArray(p.references) ? p.references : p.references ? p.references.split(/\s+/) : [];
  return {
    messageId: p.messageId ?? "",
    inReplyTo: p.inReplyTo ?? "",
    references: refs.filter(Boolean),
    subject: (p.subject ?? "").trim(),
    from: { address: (first?.address ?? "").toLowerCase(), name: first?.name ?? "" },
    to: addresses(p.to),
    cc: addresses(p.cc),
    automatic,
    text: (p.text ?? "").replace(/\r\n/g, "\n").trim(),
    // 正文里嵌的图（签名档的 logo 之类，related）不算附件
    files: p.attachments.filter((a) => !a.related).map((a, i) => ({ name: a.filename ?? `附件${i + 1}`, contentType: a.contentType, content: a.content })),
  };
}

// 回信时客户端带上的旧信从这些行开始（Gmail/Apple「On … wrote:」、中文客户端「在 … 写道：」、QQ/网易「原始邮件」、
// Outlook「-----Original Message-----」「From: … Sent:」、转发「Forwarded message」）
const QUOTE_START = [
  /^On .+wrote:\s*$/i,
  /^在.+写道[:：]\s*$/,
  /^-{2,}\s*(原始邮件|Original Message|Forwarded message|转发邮件|转发的邮件)\s*-{2,}\s*$/i,
  /^_{10,}\s*$/,
  /^(From|发件人)[:：].+/i,
  /^>/,
];
// 签名：标准的「-- 」行、手机客户端的「发自我的 iPhone」
const SIGNATURE = [/^-- ?$/, /^(发自我的|Sent from my)\s*\S+/i];

/** 正文切成新写的和引用的旧信（含转发的原信）；新写的全被切掉（比如逐段夹在原文里回）时整段当正文。 */
export function splitQuoted(text: string): { body: string; quoted: string } {
  const lines = text.split("\n");
  let cut = lines.findIndex((l) => QUOTE_START.some((r) => r.test(l.trim())));
  if (cut === -1) cut = lines.length;
  let end = lines.slice(0, cut).findIndex((l) => SIGNATURE.some((r) => r.test(l.trim())));
  if (end === -1) end = cut;
  const body = lines.slice(0, end).join("\n").trim();
  const quoted = lines.slice(cut).join("\n").trim();
  return body ? { body, quoted } : { body: text.trim(), quoted: "" };
}

/** 回信主题：已经是 Re: / 回复：的不再加。 */
export function replySubject(subject: string): string {
  const s = subject.trim();
  if (!s) return "Re: 你的来信";
  return /^(re|回复|答复)\s*[:：]/i.test(s) ? s : `Re: ${s}`;
}
