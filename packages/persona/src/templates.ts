import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 分身模板：packages/persona/templates/<id>.md，主人新建分身时拿来填 AGENT.md（第一行「名字：一句话」，别的分身列表里显示这一行）。 */
export interface PersonaTemplate {
  id: string;
  title: string;
  text: string;
}

const DIR = fileURLToPath(new URL("../templates/", import.meta.url));

export function personaTemplates(dir = DIR): PersonaTemplate[] {
  return readdirSync(dir)
    .filter((f) => /^[a-z][a-z0-9-]*\.md$/.test(f))
    .sort()
    .map((f) => {
      const text = readFileSync(`${dir}/${f}`, "utf8").trim();
      return { id: f.slice(0, -3), title: text.split("\n")[0]!.split("：")[0]!.trim(), text };
    });
}
