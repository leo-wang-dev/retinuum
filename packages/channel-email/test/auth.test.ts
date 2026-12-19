import { describe, expect, it } from "vitest";
import { dkimOwnerPass, dkimRetryable, verifyDkim, type Dkim } from "../src/index.ts";
import { rawMail, resolver, sign } from "./dkim.ts";

const OWNER = "leo@owner.com";
const verify = verifyDkim(resolver());
const pass = async (raw: Buffer, owner = OWNER) => dkimOwnerPass(await verify(raw), owner);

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
    expect(dkimOwnerPass(await v(signed), OWNER)).toBe(true);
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
    const d = (aligned: string): Dkim => ({ fromFields: 1, results: [{ status: { result: "pass", aligned }, signingHeaders: { keys: "From: To", headers: [], canonicalizedHeader: "" }, info: "" }] });
    expect(dkimOwnerPass(d("qq.com"), "a@vip.qq.com")).toBe(true);
    expect(dkimOwnerPass(d("vip.qq.com"), "a@qq.com")).toBe(true);
    expect(dkimOwnerPass(d("evilqq.com"), "a@qq.com")).toBe(false);
    expect(dkimOwnerPass(d("qq.com"), "a@evilqq.com")).toBe(false);
    expect(dkimOwnerPass({ ...d("qq.com"), fromFields: 2 }, "a@qq.com")).toBe(false);
  });
});
