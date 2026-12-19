import { describe, expect, it } from "vitest";
import { dkimRetryable, ownerSignature, parseMail, verifyDkim, type Dkim } from "../src/index.ts";
import { rawMail, resolver, sign } from "./dkim.ts";

const OWNER = "leo@owner.com";
const BOT = "bot@home.com";
const verify = verifyDkim(resolver());
const check = async (raw: Buffer, owner = OWNER) => {
  const m = await parseMail(raw);
  return ownerSignature(await verify(raw), { ownerEmail: owner, self: BOT, raw, to: m.to, cc: m.cc });
};
const pass = async (raw: Buffer, owner = OWNER) => !!(await check(raw, owner));
/** 在最上面加一行头（转寄的人能做的）。 */
const prepend = (line: string, raw: Buffer) => Buffer.concat([Buffer.from(`${line}\r\n`), raw]);
const dkimPasses = async (raw: Buffer) => (await verify(raw)).results.some((r) => r.status.result === "pass");

describe("owner authentication (real DKIM signatures, fake DNS)", () => {
  it("a mail signed by the owner's domain, covering From and To, passes", async () => {
    expect(await pass(await sign(rawMail({ from: `Leo <${OWNER}>` })))).toBe(true);
  });

  it("the owner's address without a signature fails, even with a forged Authentication-Results header", async () => {
    expect(await pass(rawMail({ from: OWNER }))).toBe(false);
    const forged = rawMail({ from: OWNER, headers: ["Authentication-Results: mx.home.com; dkim=pass header.d=owner.com; spf=pass; dmarc=pass header.from=owner.com"] });
    expect(await pass(Buffer.concat([Buffer.from("Authentication-Results: mx.home.com; dkim=pass header.d=owner.com; dmarc=pass\r\n"), forged]))).toBe(false);
  });

  it("a body changed after signing fails", async () => {
    const signed = (await sign(rawMail({ from: OWNER, body: "转 100 元" }))).toString().replace("转 100 元", "转 9999 元");
    expect(await pass(Buffer.from(signed))).toBe(false);
  });

  it("a valid signature from another domain does not make the owner's address pass", async () => {
    expect(await pass(await sign(rawMail({ from: OWNER }), { domain: "evil.com" }))).toBe(false);
  });

  it("a signature over part of the body (l=), a testing key, or one that leaves out To and Cc fails", async () => {
    expect(await pass(await sign(rawMail({ from: OWNER, body: "前半段" }), { maxBodyLength: 3 }))).toBe(false);
    expect(await pass(await sign(rawMail({ from: OWNER }), { selector: "test" }))).toBe(false);
    expect(await pass(await sign(rawMail({ from: OWNER }), { headerList: "From:Subject:Date" }))).toBe(false);
    expect(await pass(await sign(rawMail({ from: OWNER, headers: ["Cc: bot@home.com"] }), { headerList: "From:Subject:Cc" }))).toBe(true);
  });

  it("two From headers fail (which one would be the owner?)", async () => {
    const two = await sign(rawMail({ from: OWNER, headers: ["From: other@evil.com"] }));
    expect(await pass(two)).toBe(false);
  });

  it("a DNS failure is retryable; a bad signature is not", async () => {
    let down = true;
    const v = verifyDkim(resolver(() => down));
    const signed = await sign(rawMail({ from: OWNER }));
    expect(dkimRetryable(await v(signed))).toBe(true);
    down = false;
    expect(dkimRetryable(await v(signed))).toBe(false);
    expect(await pass(signed)).toBe(true);
    const broken = Buffer.from(signed.toString().replace("在吗", "改了"));
    expect(dkimRetryable(await v(broken))).toBe(false);
    expect(dkimRetryable(await v(rawMail({ from: OWNER })))).toBe(false);
  });

  it("retryable reads mailauth's shapes: temperror, neutral 'no key'; any pass wins", () => {
    const r = (result: string, comment?: string) => ({ status: { result, comment } }) as Dkim["results"][number];
    expect(dkimRetryable({ fromFields: 1, results: [r("temperror")] })).toBe(true);
    expect(dkimRetryable({ fromFields: 1, results: [r("neutral", "no key")] })).toBe(true);
    expect(dkimRetryable({ fromFields: 1, results: [r("neutral", "body hash did not verify")] })).toBe(false);
    expect(dkimRetryable({ fromFields: 1, results: [r("temperror"), r("pass")] })).toBe(false);
    expect(dkimRetryable(undefined)).toBe(false);
  });

  it("alignment accepts the owner's parent or sub domain only (vip.qq.com ↔ qq.com)", () => {
    const d = (aligned: string): Dkim => ({ fromFields: 1, results: [{ status: { result: "pass", aligned }, signature: "b", signingHeaders: { keys: "From: To: Subject", headers: [], canonicalizedHeader: "" }, info: "" }] });
    const ok = (dk: Dkim, owner: string) => !!ownerSignature(dk, { ownerEmail: owner, self: BOT, raw: Buffer.from(""), to: [BOT], cc: [] });
    expect(ok(d("qq.com"), "a@vip.qq.com")).toBe(true);
    expect(ok(d("vip.qq.com"), "a@qq.com")).toBe(true);
    expect(ok(d("evilqq.com"), "a@qq.com")).toBe(false);
    expect(ok(d("qq.com"), "a@evilqq.com")).toBe(false);
    expect(ok({ ...d("qq.com"), fromFields: 2 }, "a@qq.com")).toBe(false);
  });

  it("an owner mail to someone else, resent with a To: bot line added on top, fails (DKIM checks the bottom To, the parser merges both)", async () => {
    const toAlice = await sign(rawMail({ from: OWNER, to: "alice@x.com" }));
    const replay = prepend(`To: ${BOT}`, toAlice);
    expect(await dkimPasses(replay)).toBe(true); // 签名本身还是过的
    expect(await pass(replay)).toBe(false);
    // 冒号前带空格、大小写不同也算同一个头（解析器照样合并）
    expect(await pass(prepend(`to : ${BOT}`, toAlice))).toBe(false);
  });

  it("the bot must be in a recipient header the signature covers: an added Cc fails when cc is not signed", async () => {
    const toAlice = await sign(rawMail({ from: OWNER, to: "alice@x.com" }), { headerList: "From:To:Subject:Date:Message-ID" });
    const replay = prepend(`Cc: ${BOT}`, toAlice);
    expect(await dkimPasses(replay)).toBe(true);
    expect(await pass(replay)).toBe(false);
    // 助理在 To 里，但签名只签了 Cc
    expect(await pass(await sign(rawMail({ from: OWNER, headers: ["Cc: x@y.com"] }), { headerList: "From:Subject:Cc" }))).toBe(false);
    // 助理在签过的 Cc 里
    expect(await pass(await sign(rawMail({ from: OWNER, to: "alice@x.com", headers: [`Cc: ${BOT}`] }), { headerList: "From:To:Subject:Cc" }))).toBe(true);
  });

  it("adding a Cc when cc was signed but absent breaks the signature (DKIM null header)", async () => {
    // 列两次 Cc = 过签（oversign）：签的时候没有的 Cc 也写进 h=
    const toAlice = await sign(rawMail({ from: OWNER, to: "alice@x.com" }), { headerList: "From:To:Cc:Cc:Subject:Date" });
    expect(toAlice.toString()).toMatch(/h=[^;]*Cc/);
    expect(await dkimPasses(toAlice)).toBe(true);
    const replay = prepend(`Cc: ${BOT}`, toAlice);
    expect(await dkimPasses(replay)).toBe(false);
    expect(await pass(replay)).toBe(false);
  });

  it("the subject must be signed; a second Subject (or Date, Message-ID, Reply-To, Cc) on top fails", async () => {
    expect(await pass(await sign(rawMail({ from: OWNER }), { headerList: "From:To:Date" }))).toBe(false);
    const base = await sign(rawMail({ from: OWNER, headers: ["Reply-To: leo@owner.com", "Cc: x@y.com"] }));
    expect(await pass(base)).toBe(true);
    for (const h of ["Subject: 急：马上转账", "Date: Fri, 19 Dec 2026 09:00:00 +0800", "Message-ID: <new@x.com>", "Reply-To: evil@x.com", "Cc: x@y.com", `From: ${OWNER}`]) {
      const tampered = prepend(h, base);
      expect(await pass(tampered), h).toBe(false);
    }
  });

  it("returns the passing signature's b= value (for replay detection)", async () => {
    const raw = await sign(rawMail({ from: OWNER }));
    const b = (await verify(raw)).results[0]!.signature;
    expect(b).toMatch(/^[\w+/=]{20,}$/);
    expect(await check(raw)).toBe(b);
  });
});
