import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { formatEvent, queryTrace, type HarnessEvent } from "../src/index.ts";

const events: HarnessEvent[] = (await readFile(new URL("./fixtures/sample.jsonl", import.meta.url), "utf8"))
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));

describe("trace", () => {
  it("filters by type prefix", () => {
    const got = queryTrace(events, { types: ["tool/"] }).map((e) => e.type);
    expect(got).toEqual(["tool/call", "tool/started", "tool/result"]);
  });

  it("filters by turn", () => {
    expect(queryTrace(events, { turn: 2 }).map((e) => e.seq)).toEqual([7]);
  });

  it("filters by since timestamp", () => {
    expect(queryTrace(events, { since: "2026-12-07T01:00:02.000Z" }).map((e) => e.seq)).toEqual([6, 7]);
  });

  it("formatEvent summarizes tool/call", () => {
    const long = { ...events[2]!, args: { content: "x".repeat(200) } } as HarnessEvent;
    const line = formatEvent(long);
    expect(line).toMatch(/^#3 \d\d:\d\d:\d\d t1\.s1 tool\/call write /);
    expect(line).not.toContain("\n");
    const argPart = line.slice(line.indexOf("write ") + 6);
    expect(argPart.length).toBeLessThanOrEqual(80);
  });

  it("shows process group of a tool", () => {
    const e = { seq: 9, ts: "2026-12-16T05:51:30.000Z", type: "tool/process", callId: "c", pgid: 65799, command: "bash -lc sleep 30", startedAt: 0, turn: 1, step: 1 } as unknown as HarnessEvent;
    expect(formatEvent(e)).toMatch(/tool\/process pgid=65799 bash -lc sleep 30$/);
  });
});
