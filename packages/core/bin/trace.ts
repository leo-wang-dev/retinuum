// 用法：rt-trace <log.jsonl> [--type tool/]... [--turn 3] [--since 2026-12-07T01:00:00Z]
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { formatEvent, queryTrace, type HarnessEvent } from "../src/index.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { type: { type: "string", multiple: true }, turn: { type: "string" }, since: { type: "string" } },
});
const file = positionals[0];
if (!file) {
  console.error("usage: rt-trace <log.jsonl> [--type prefix]... [--turn n] [--since iso]");
  process.exit(2);
}
const events: HarnessEvent[] = (await readFile(file, "utf8"))
  .split("\n")
  .filter(Boolean)
  .flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // trace 只读不修：残缺行跳过
    }
  });
const picked = queryTrace(events, {
  types: values.type,
  turn: values.turn === undefined ? undefined : Number(values.turn),
  since: values.since,
});
for (const e of picked) console.log(formatEvent(e));
