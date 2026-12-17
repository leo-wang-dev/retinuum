import type { HarnessEvent, ThreadKey } from "@retinuum/core";
import type { ThreadEvent } from "@retinuum/loop";
import { projectFor, transcriptOf, type ClaudeMem } from "./claude-mem.ts";
import type { MemoryIndex } from "./index-db.ts";

/**
 * 给一条对话线接上记忆：每条事件落盘后进全文索引；每轮结束后在后台把这一轮送进 claude-mem。
 * 记忆失败不影响对话，只报给 onError。flush() 等后台送完（测试和退出时用）。
 */
export function attachMemory(
  thread: { subscribe(fn: (e: ThreadEvent) => void): () => void },
  key: ThreadKey,
  opts: { index: MemoryIndex; mem?: ClaudeMem; onError?: (err: unknown) => void },
): { flush(): Promise<void>; detach(): void } {
  let turn: HarnessEvent[] = [];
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
    // 一轮 = 上一个 turn/end 之后的所有事件：主人的消息（inbox/received）落盘在 turn/start 之前
    turn.push(e);
    if (e.type !== "turn/end") return;
    const events = turn;
    turn = [];
    if (!opts.mem || !projectFor(key)) return;
    const { prompt, text, tainted } = transcriptOf(events, { keepExternalMessages: key.trust.kind === "group" });
    if (!text) return;
    const mem = opts.mem;
    chain = chain.then(() => mem.ingest(key, prompt, text, tainted)).catch(report); // 按顺序送，前一轮失败不挡后一轮
  });
  return { flush: () => chain, detach };
}
