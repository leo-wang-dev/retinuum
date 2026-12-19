/** 测试用：真的 DKIM 签名（mailauth）+ 假 DNS，不联网也能端到端验签。 */
import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth";
import type { DNSResolver } from "mailauth";

const key = (flags = "") => {
  const k = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const pub = k.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { priv: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), txt: `v=DKIM1; k=rsa;${flags} p=${pub}` };
};
// 每个域一把钥匙；selector "test" 是 t=y 的测试钥匙
const keys: Record<string, { priv: string; txt: string }> = {
  "s1._domainkey.owner.com": key(),
  "s1._domainkey.evil.com": key(),
  "test._domainkey.owner.com": key(" t=y;"),
};

/** 假 DNS。down：查什么都 ENOTFOUND（DNS 抽风）。 */
export const resolver =
  (down = () => false): DNSResolver =>
  async (name, type) => {
    const k = keys[name];
    if (down() || type !== "TXT" || !k) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
    return [[k.txt]];
  };

export const CRLF = "\r\n";
let n = 0;
/** 一封信（原始字节）。 */
export function rawMail(o: { from: string; to?: string; subject?: string; body?: string; id?: string; inReplyTo?: string; headers?: string[] }): Buffer {
  return Buffer.from(
    [
      `From: ${o.from}`,
      `To: ${o.to ?? "bot@home.com"}`,
      `Subject: ${o.subject ?? "你好"}`,
      `Date: Thu, 18 Dec 2026 09:00:00 +0800`,
      `Message-ID: ${o.id ?? `<m${++n}.${Math.random()}@test>`}`,
      ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.inReplyTo}`] : []),
      "Content-Type: text/plain; charset=utf-8",
      ...(o.headers ?? []),
      "",
      o.body ?? "在吗",
    ].join(CRLF),
  );
}

/** 用 domain 的钥匙签名。 */
export async function sign(raw: Buffer, o: { domain?: string; selector?: string; headerList?: string; maxBodyLength?: number } = {}): Promise<Buffer> {
  const domain = o.domain ?? "owner.com";
  const selector = o.selector ?? "s1";
  const r = await dkimSign(raw, {
    signatureData: [{ signingDomain: domain, selector, privateKey: keys[`${selector}._domainkey.${domain}`]!.priv, maxBodyLength: o.maxBodyLength }],
    headerList: o.headerList,
  });
  if (r.errors.length) throw new Error(JSON.stringify(r.errors));
  return Buffer.concat([Buffer.from(r.signatures), raw]);
}
