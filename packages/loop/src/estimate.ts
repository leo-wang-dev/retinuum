/** 中日韩文字和全角标点：大约一字一个 token。 */
const CJK = /[　-〿぀-ヿ㐀-䶿一-鿿가-힯＀-￯]/g;
export const IMAGE_TOKENS = 1200;

/** CJK 每字 1，其余每 4 个字符 1，向上取整。 */
export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
}
