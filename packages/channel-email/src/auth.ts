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

/** 这些头在最上层出现两次就不认：解析器把两份合起来或取其一，DKIM 验的是最下面那份，两边看到的不是同一封信。 */
const SINGLE = ["from", "to", "cc", "subject", "date", "message-id", "reply-to"];

/** 最上层头块（第一行空行之前、不含正文和附件里的头）里出现不止一次的头。 */
export function repeatedHeaders(raw: Buffer): string[] {
  const text = raw.toString("latin1");
  const end = text.search(/\r?\n\r?\n/);
  const names = (end === -1 ? text : text.slice(0, end)).split(/\r?\n/).map((l) => /^([^\s:]+)[ \t]*:/.exec(l)?.[1]?.toLowerCase());
  return SINGLE.filter((h) => names.filter((n) => n === h).length > 1);
}

export interface OwnerCheck {
  ownerEmail: string;
  /** 助理自己的地址：得在签名签过的收件人头里。 */
  self: string;
  raw: Buffer;
  /** To / Cc 里的地址（小写），分开给：签名可能只签了其中一个。 */
  to: string[];
  cc: string[];
}

/**
 * 算主人就返回通过的那个签名的 b= 值（调用方记下来防原样重发），不算返回 undefined。要同时满足：
 * - 只有一个 From，最上层 From/To/Cc/Subject/Date/Message-ID/Reply-To 都不重复（否则在信头上面加一行 To: 助理，
 *   解析器合并两份 To、DKIM 只验最下面那份，主人发给别人的信就能转寄过来重放）；
 * - 某个签名 pass、mailauth 判定它和 From 对齐、对齐的域是主人邮箱的域（或其上下级）；签了全部正文（没有 l= 截断，
 *   否则能在后面接上任意内容）；不是测试密钥；
 * - 这个签名签了 Subject（否则主题能换成任意的话，主题会进正文）；
 * - 助理在这个签名签过的收件人头里：签了 to 就看 To、签了 cc 就看 Cc（YOS 9bec5c8）。签名列了、签的时候没有的头
 *   （DKIM 的空头）事后加上签名就不过，不用另外管。
 */
export function ownerSignature(dkim: Dkim | undefined, c: OwnerCheck): string | undefined {
  if (!dkim || dkim.fromFields !== 1 || repeatedHeaders(c.raw).length) return undefined;
  const owner = domainOf(c.ownerEmail);
  const self = c.self.toLowerCase();
  const ok = dkim.results.find((r) => {
    const st = r.status;
    if (st.result !== "pass" || st.testing || (st.underSized ?? 0) > 0 || !st.aligned || !r.signature) return false;
    // mailauth 给的是 "Date: Subject: To: From"
    const signed = (r.signingHeaders?.keys ?? "").toLowerCase().split(/[:\s]+/);
    if (!signed.includes("subject")) return false;
    if (!((signed.includes("to") && c.to.includes(self)) || (signed.includes("cc") && c.cc.includes(self)))) return false;
    const d = st.aligned.toLowerCase();
    return d === owner || owner.endsWith(`.${d}`) || d.endsWith(`.${owner}`);
  });
  return ok?.signature;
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
