import { isAbsolute, resolve } from "node:path";
import type { ToolOutput } from "@retinuum/loop";

export const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });
export const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });

export const resolvePath = (cwd: string, path: string) => (isAbsolute(path) ? path : resolve(cwd, path));

export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** 超过 max 字符只留头尾，中间标注省略了多少。 */
export function clipMiddle(s: string, max = 30000): string {
  if (s.length <= max) return s;
  const keep = Math.floor((max - 40) / 2);
  return `${s.slice(0, keep)}\n…（省略了 ${s.length - keep * 2} 个字符）…\n${s.slice(-keep)}`;
}
