import { appendFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openJsonlEventLog, type ThreadKey } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };

async function tempLog() {
  const dir = await mkdtemp(join(tmpdir(), "retinuum-log-"));
  return join(dir, "thread.jsonl");
}

describe("JsonlEventLog", () => {
  it("appends with increasing seq and survives reopen", async () => {
    const path = await tempLog();
    const log = await openJsonlEventLog(path, key);
    await log.append({ type: "turn/start" }, { turn: 1 });
    await log.append({ type: "notice", text: "hi" }, { turn: 1, step: 1 });
    await log.append({ type: "turn/end", stop: "done" }, { turn: 1 });

    const reopened = await openJsonlEventLog(path, key);
    const events = await reopened.readAll();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events[1]).toMatchObject({ type: "notice", text: "hi", turn: 1, step: 1 });

    const next = await reopened.append({ type: "turn/start" });
    expect(next.seq).toBe(4);
    expect(reopened.lastSeq()).toBe(4);
  });

  it("drops a torn last line", async () => {
    const path = await tempLog();
    const log = await openJsonlEventLog(path, key);
    for (let i = 0; i < 3; i++) await log.append({ type: "notice", text: `n${i}` });
    await appendFile(path, '{"seq":4,"ty');

    const reopened = await openJsonlEventLog(path, key);
    expect((await reopened.readAll()).length).toBe(3);
    const next = await reopened.append({ type: "notice", text: "after crash" });
    expect(next.seq).toBe(4);

    const again = await openJsonlEventLog(path, key);
    expect((await again.readAll()).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it("throws on a corrupt middle line", async () => {
    const path = await tempLog();
    const log = await openJsonlEventLog(path, key);
    await log.append({ type: "notice", text: "a" });
    await appendFile(path, "garbage\n");
    await log.append({ type: "notice", text: "b" });

    await expect(openJsonlEventLog(path, key)).rejects.toThrow(/corrupt/);
  });

  it("every event carries thread key", async () => {
    const path = await tempLog();
    const log = await openJsonlEventLog(path, key);
    await log.append({ type: "turn/start" });
    await log.append({ type: "notice", text: "x" });
    for (const e of await log.readAll()) {
      expect(e).toMatchObject({ persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } });
      expect(typeof e.ts).toBe("string");
    }
  });

  it("a last line that lost only its newline does not glue the next append onto it", async () => {
    const path = await tempLog();
    const log = await openJsonlEventLog(path, key);
    await log.append({ type: "turn/start" }, { turn: 1 });
    await log.append({ type: "notice", text: "hi" }, { turn: 1 });
    const { readFile, writeFile } = await import("node:fs/promises");
    const text = await readFile(path, "utf8");
    await writeFile(path, text.slice(0, -1)); // 只丢了最后的换行

    const reopened = await openJsonlEventLog(path, key);
    expect((await reopened.readAll()).map((e) => e.seq)).toEqual([1, 2]);
    await reopened.append({ type: "turn/end", stop: "done" }, { turn: 1 });
    const again = await openJsonlEventLog(path, key);
    expect((await again.readAll()).map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("concurrent appends get distinct seqs in file order", async () => {
    const path = await tempLog();
    const log = await openJsonlEventLog(path, key);
    const got = await Promise.all(Array.from({ length: 20 }, (_, i) => log.append({ type: "notice", text: String(i) })));
    expect(new Set(got.map((e) => e.seq)).size).toBe(20);
    const reopened = await openJsonlEventLog(path, key);
    expect((await reopened.readAll()).map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });
});
