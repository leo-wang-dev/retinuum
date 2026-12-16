import { isAbsolute, resolve } from "node:path";
import type { ToolOutput } from "@retinuum/loop";

export const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });
export const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });

export const resolvePath = (cwd: string, path: string) => (isAbsolute(path) ? path : resolve(cwd, path));

export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const clipKeep = (max: number) => Math.floor((max - 40) / 2);
const clipNote = (omitted: number) => `\n…（省略了 ${omitted} 个字符）…\n`;

/** 超过 max 字符只留头尾，中间标注省略了多少。 */
export function clipMiddle(s: string, max = 30000): string {
  if (s.length <= max) return s;
  const keep = clipKeep(max);
  return `${s.slice(0, keep)}${clipNote(s.length - keep * 2)}${s.slice(-keep)}`;
}

/** 边收边截的输出缓冲：只留开头和结尾，内存有上限；结果和 clipMiddle(全部输出) 一样。 */
export class HeadTail {
  private head = "";
  private tail = "";
  private total = 0;
  constructor(private readonly max = 30000) {}
  push(s: string) {
    this.total += s.length;
    const keep = clipKeep(this.max);
    if (this.head.length < keep) {
      const take = keep - this.head.length;
      this.head += s.slice(0, take);
      s = s.slice(take);
    }
    if (!s) return;
    this.tail += s;
    if (this.tail.length > 2 * keep) this.tail = this.tail.slice(-keep);
  }
  /** 目前在内存里攒了多少字符。 */
  held() {
    return this.head.length + this.tail.length;
  }
  text() {
    if (this.total <= this.max) return this.head + this.tail;
    const keep = clipKeep(this.max);
    return `${this.head}${clipNote(this.total - keep * 2)}${this.tail.slice(-keep)}`;
  }
}
