import { appendFile, open, readFile, truncate } from "node:fs/promises";
import type { EventBody, HarnessEvent, ThreadKey } from "./types.ts";

export interface EventLog {
  readonly key: ThreadKey;
  /** 追加一条事件；fsync 落盘之后才返回。 */
  append(body: EventBody, at?: { turn?: number; step?: number }): Promise<HarnessEvent>;
  readAll(): Promise<HarnessEvent[]>;
  lastSeq(): number;
}

/** 读出已有事件。末行残缺（写到一半被杀）就丢掉并截断文件；中间行坏了说明日志损坏，直接抛错。 */
async function load(path: string): Promise<HarnessEvent[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const lines = text.split("\n");
  const events: HarnessEvent[] = [];
  let goodBytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isLast = i === lines.length - 1;
    if (line === "" && isLast) break;
    try {
      events.push(JSON.parse(line) as HarnessEvent);
      goodBytes += Buffer.byteLength(line) + 1;
    } catch {
      if (!isLast) throw new Error(`event log corrupt at line ${i + 1}: ${path}`);
      console.warn(`[event-log] dropped torn last line in ${path}`);
      await truncate(path, goodBytes);
      return events;
    }
  }
  // 最后一行完整、只丢了换行：补上换行，否则下一次追加会粘在这一行后面
  if (text.length > 0 && !text.endsWith("\n")) await appendFile(path, "\n");
  return events;
}

export async function openJsonlEventLog(path: string, key: ThreadKey): Promise<EventLog> {
  const events = await load(path);
  let seq = events.at(-1)?.seq ?? 0;
  const handle = await open(path, "a");
  // 追加排成一队：并发调用时各自拿到不同的 seq，写进文件的顺序和 seq 一致
  let queue: Promise<unknown> = Promise.resolve();

  return {
    key,
    append(body, at) {
      const write = async () => {
        const event = { ...body, ...key, seq: seq + 1, ts: new Date().toISOString(), ...at } as HarnessEvent;
        await handle.write(JSON.stringify(event) + "\n");
        await handle.sync();
        seq = event.seq;
        events.push(event);
        return event;
      };
      const p = queue.then(write, write);
      queue = p.catch(() => {});
      return p;
    },
    async readAll() {
      return [...events];
    },
    lastSeq: () => seq,
  };
}
