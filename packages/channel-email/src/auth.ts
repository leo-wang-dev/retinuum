/**
 * 这封信是不是主人发的。From 谁都能写，所以只看本机验 DKIM 签名的结果（mailauth，MIT，查发件域 DNS 公钥）：
 * 不信信里的 Authentication-Results 头——收信服务商不加这个头时，最上面那条就是发件人自己写的（YOS eb019b1）。
 * SPF 用不上：要发信方的 IP，从 IMAP 拿到的信里只有 Received 头，同样能伪造。
 */
import { dkimVerify } from "mailauth";
import type { DKIMVerifyResult, DNSResolver } from "mailauth";

export type Dkim = Pick<DKIMVerifyResult, "fromFields" | "results">;
export type VerifyDkim = (raw: Buffer) => Promise<Dkim>;

/** 本机验签。测试时给假的 DNS。 */
export const verifyDkim = (resolver?: DNSResolver): VerifyDkim => (raw) => dkimVerify(raw, resolver ? { resolver } : {});

const domainOf = (a: string) => a.split("@").pop()!.toLowerCase();

/**
 * 算主人：只有一个 From；某个签名 pass、mailauth 判定它和 From 对齐、对齐的域是主人邮箱的域（或其上下级）；
 * 签了全部正文（没有 l= 截断，否则能在后面接上任意内容）；不是测试密钥；签名覆盖了 To 或 Cc
 * （否则主人签过名、发给别人的旧信，原样转寄给助理也能过——YOS 9bec5c8；收件人里得有助理由调用方核对）。
 */
export function dkimOwnerPass(dkim: Dkim | undefined, ownerEmail: string): boolean {
  if (!dkim || dkim.fromFields !== 1) return false;
  const owner = domainOf(ownerEmail);
  return dkim.results.some((r) => {
    const st = r.status;
    if (st.result !== "pass" || st.testing || (st.underSized ?? 0) > 0 || !st.aligned) return false;
    // mailauth 给的是 "Date: Subject: To: From"
    const signed = (r.signingHeaders?.keys ?? "").toLowerCase().split(/[:\s]+/);
    if (!signed.includes("to") && !signed.includes("cc")) return false;
    const d = st.aligned.toLowerCase();
    return d === owner || owner.endsWith(`.${d}`) || d.endsWith(`.${owner}`);
  });
}

/**
 * 没有签名通过，但像是一时的：temperror，或 neutral「no key」——DNS 查不到公钥时 mailauth 这么报，
 * 真机上 Gmail 的真信在 DNS 抽风时就是这样（YOS 0e1569a）。主人的信先别判，下一轮再验（调用方限次数）。
 */
export function dkimRetryable(dkim: Dkim | undefined): boolean {
  const rs = dkim?.results ?? [];
  if (rs.some((r) => r.status.result === "pass")) return false;
  return rs.some((r) => r.status.result === "temperror" || (r.status.result === "neutral" && /no key/i.test(r.status.comment ?? "")));
}
