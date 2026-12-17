import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 一个分身：独立的身份（设计文档 5.10）。刚建时只要名字和做法说明，工具和预算之后再配。 */
export interface Persona {
  id: string;
  name: string;
  /** 做法说明：进这个分身的系统提示词。 */
  instructions: string;
  /** 可用工具（名字或 group:xxx）；不写 = 用默认。 */
  tools?: string[];
  /** 每天的预算（美元），含它派出去的活；不写 = 用默认。 */
  budgetUsd?: number;
}

export const MAIN = "main";
/** 小写字母开头，只含小写字母、数字、连字符：要进 project 名和文件路径，不能带 ~ /。 */
const ID = /^[a-z][a-z0-9-]{0,31}$/;
const file = (root: string, id: string) => join(root, id, "persona.md");

function parse(id: string, text: string): Persona {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const head = new Map<string, string>();
  for (const line of (m?.[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) head.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  const p: Persona = { id, name: head.get("name") || id, instructions: (m ? m[2]! : text).trim() };
  const tools = head.get("tools");
  if (tools) p.tools = tools.split(",").map((t) => t.trim()).filter(Boolean);
  const budget = Number(head.get("budget"));
  if (head.has("budget") && Number.isFinite(budget)) p.budgetUsd = budget;
  return p;
}

/** 读出所有分身（按 id 排序，main 总在第一个；没有 main 的文件也有一个默认的）。 */
export function loadPersonas(root: string): Persona[] {
  const ids = existsSync(root) ? readdirSync(root).filter((d) => ID.test(d) && existsSync(file(root, d))) : [];
  const ps = ids.sort().map((id) => parse(id, readFileSync(file(root, id), "utf8")));
  const main = ps.find((p) => p.id === MAIN) ?? { id: MAIN, name: "主分身", instructions: "" };
  return [main, ...ps.filter((p) => p.id !== MAIN)];
}

/** 新建一个分身：只写名字和做法说明。 */
export function createPersona(root: string, p: { id: string; name: string; instructions: string }): Persona {
  if (!ID.test(p.id)) throw new Error(`分身 id 只能用小写字母开头的字母、数字、连字符（最长 32）：${p.id}`);
  if (existsSync(file(root, p.id))) throw new Error(`已经有分身 ${p.id} 了`);
  const name = p.name.replace(/\s+/g, " ").trim() || p.id;
  mkdirSync(join(root, p.id), { recursive: true });
  writeFileSync(file(root, p.id), `---\nname: ${name}\n---\n${p.instructions.trim()}\n`, { flag: "wx" });
  return { id: p.id, name, instructions: p.instructions.trim() };
}
