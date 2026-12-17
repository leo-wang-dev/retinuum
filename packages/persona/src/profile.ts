import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 一个分身 = personas/<id>/AGENT.md 这个文件：里面是它的做法，主人或分身自己写，它也可以自己改。
 * 写出这个文件就是建了一个分身（像 Grok Bot：建的时候只给名字，活儿在第一条消息里交代，它自己记住）。
 */
export interface Persona {
  id: string;
  /** AGENT.md 的内容，每轮开头读进它的系统提示词。 */
  instructions: string;
}

export const MAIN = "main";
/** 小写字母开头，只含小写字母、数字、连字符：要进记忆的 project 名和文件路径，不能带 ~ /。 */
const ID = /^[a-z][a-z0-9-]{0,31}$/;
export const agentFile = (root: string, id: string) => join(root, id, "AGENT.md");

/** 读出所有分身（按 id 排序，main 总在第一个；没有文件也有 main）。 */
export function loadPersonas(root: string): Persona[] {
  const ids = existsSync(root) ? readdirSync(root).filter((d) => ID.test(d) && existsSync(agentFile(root, d))) : [];
  const ps = ids.sort().map((id) => ({ id, instructions: readFileSync(agentFile(root, id), "utf8").trim() }));
  return [ps.find((p) => p.id === MAIN) ?? { id: MAIN, instructions: "" }, ...ps.filter((p) => p.id !== MAIN)];
}

/** 主人在终端里建分身（/new）用；分身自己建就直接写文件。 */
export function createPersona(root: string, id: string, instructions: string): Persona {
  if (!ID.test(id)) throw new Error(`分身 id 只能用小写字母开头的字母、数字、连字符（最长 32）：${id}`);
  if (existsSync(agentFile(root, id))) throw new Error(`已经有分身 ${id} 了`);
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(agentFile(root, id), `${instructions.trim()}\n`, { flag: "wx" });
  return { id, instructions: instructions.trim() };
}
