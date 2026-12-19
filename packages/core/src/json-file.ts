import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * 存状态的小 JSON 文件：写到临时文件再改名（改名是原子的），写到一半掉电不会留下半个文件；
 * 读不出来（不存在、坏了）用 fallback，坏的另存一份 .bad 方便查（12-19 整体审查：空文件让网关和渠道起不来）。
 */
export function writeJsonFile(file: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), mode === undefined ? {} : { mode });
  renameSync(tmp, file);
}

export function readJsonFile<T>(file: string, fallback: () => T, log?: (s: string) => void): T {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return fallback();
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    log?.(`${file} 坏了（可能是写到一半断电），从头来；原内容另存为 ${file}.bad`);
    try {
      writeFileSync(`${file}.bad`, text);
    } catch {
      // 存不了就算了
    }
    return fallback();
  }
}
