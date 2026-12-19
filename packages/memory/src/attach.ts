import type { HarnessEvent, ThreadKey } from "@retinuum/core";
import type { ThreadEvent } from "@retinuum/loop";
import { projectFor, transcriptOf, type ClaudeMem } from "./claude-mem.ts";
import type { MemoryIndex } from "./index-db.ts";

/**
 * 给一条对话线接上记忆：每条事件落盘后进全文索引；每轮结束后在后台把这一轮送进 claude-mem。
 * 一轮 = 日志里上一个 turn/end 之后到这个 turn/end 的所有事件，从日志取：崩溃后续跑的那一轮，前半段是上个进程写的，
 * 订阅收不到（主人的消息落盘在 turn/start 之前，也在这一段里）。
 * 记忆失败不影响对话，只报给 onError。flush() 等后台送完（测试和退出时用）。
 */
export function attachMemory(
  thread: { subscribe(fn: (e: ThreadEvent) => void): () => void },
  key: ThreadKey,
  opts: { log: { readAll(): Promise<HarnessEvent[]> }; index: MemoryIndex; mem?: ClaudeMem; onError?: (err: unknown) => void },
): { flush(): Promise<void>; detach(): void } {
  let chain = Promise.resolve();
  const report = (err: unknown) => opts.onError?.(err);
  const detach = thread.subscribe((te) => {
    if (te.type !== "logged") return;
    const e = te.event;
    try {
      opts.index.sync([e]);
    } catch (err) {
      report(err);
    }
    if (e.type !== "turn/end" || !opts.mem || !projectFor(key)) return;
    const mem = opts.mem;
    // 按顺序送，前一轮失败不挡后一轮
    chain = chain
      .then(async () => {
        const all = await opts.log.readAll();
        const end = all.findIndex((x) => x.seq === e.seq);
        let start = end;
        while (start > 0 && all[start - 1]!.type !== "turn/end") start--;
        const { prompt, text, tainted } = transcriptOf(all.slice(start, end + 1), { keepExternalMessages: key.trust.kind === "group" });
        if (text) await mem.ingest(key, prompt, text, tainted);
      })
      .catch(report);
  });
  return { flush: () => chain, detach };
}
