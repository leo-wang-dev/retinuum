import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { openJsonlEventLog, type HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { createThread, type ThreadRunner, type ToolDefinition } from "../src/index.ts";
import { harness, key, tempLogPath } from "./helpers.ts";

function hookTool(during: () => unknown): ToolDefinition {
  return {
    tool: { name: "work", description: "does work", parameters: obj({}) },
    idempotent: true,
    async execute() {
      await during();
      return { content: [{ type: "text", text: "worked" }] };
    },
  };
}
const workCall = (id: string) => fauxAssistantMessage(fauxToolCall("work", {}, { id }), { stopReason: "toolUse" });
const received = (events: HarnessEvent[], turn?: number) =>
  events.flatMap((e) => (e.type === "inbox/received" && (turn === undefined || e.turn === turn) ? [e] : []));
const replies = (n: number) => Array.from({ length: n }, (_, i) => fauxAssistantMessage(`回复${i + 1}`));

describe("inbox", () => {
  it("writes inbox/queued on arrival, before the running tool finishes", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([hookTool(() => thread.send("顺便看下这个", { mode: "followUp" }))]);
    faux.setResponses([workCall("c1"), ...replies(2)]);
    thread = await createThread(cfg);
    await thread.send("开始");
    await thread.whenIdle();
    const events = await log.readAll();
    const queued = events.find((e) => e.type === "inbox/queued" && e.text === "顺便看下这个")!;
    const result = events.find((e) => e.type === "tool/result")!;
    expect(queued.seq).toBeLessThan(result.seq);
    expect(queued.turn).toBeUndefined();
    expect(received(events, 2)).toEqual([expect.objectContaining({ text: "顺便看下这个", queuedSeq: queued.seq })]);
  });

  it("re-queues items that arrived but were never processed before a crash", async () => {
    const path = await tempLogPath();
    const raw = await openJsonlEventLog(path, key);
    await raw.append({ type: "inbox/queued", source: "owner", text: "崩溃前收到的", external: false, mode: "steer" });
    const { faux, log, cfg } = await harness(undefined, path);
    faux.setResponses(replies(1));
    const t = await createThread(cfg);
    expect(await t.whenIdle()).toBe("done");
    expect(received(await log.readAll()).map((e) => e.text)).toEqual(["崩溃前收到的"]);
  });

  it("drops redelivered messages by msgId, also across restarts", async () => {
    const path = await tempLogPath();
    const first = await harness(undefined, path);
    first.faux.setResponses(replies(3));
    const t = await createThread(first.cfg);
    expect(await t.send("你好", { msgId: "wx-1" })).toBe(true);
    await t.whenIdle();
    expect(await t.send("你好", { msgId: "wx-1" })).toBe(false);
    expect(await t.send("你好")).toBe(true); // 没有编号的不去重
    await t.whenIdle();
    const again = await harness(undefined, path);
    const t2 = await createThread(again.cfg);
    expect(await t2.send("你好", { msgId: "wx-1" })).toBe(false);
    expect(received(await again.log.readAll())).toHaveLength(2);
  });

  it("merges messages arriving within the debounce window into one turn", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses(replies(3));
    const t = await createThread({ ...cfg, inbox: { debounceMs: 80 } });
    await t.send("第一句");
    await new Promise((r) => setTimeout(r, 20));
    await t.send("第二句");
    await new Promise((r) => setTimeout(r, 20));
    await t.send("第三句");
    await t.whenIdle();
    const events = await log.readAll();
    expect(events.filter((e) => e.type === "turn/start")).toHaveLength(1);
    expect(received(events, 1).map((e) => e.text)).toEqual(["第一句", "第二句", "第三句"]);
  });

  it("non-owner items wait for the next turn; the next turn takes them in arrival order (no priorities: the model sorts them out)", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([
      hookTool(async () => {
        await thread.send("到点：写日报", { source: "schedule" });
        await thread.send("邮件到了", { source: "event", external: true });
        await thread.send("还有这个", { mode: "followUp" });
      }),
    ]);
    faux.setResponses([workCall("c1"), ...replies(2)]);
    thread = await createThread(cfg);
    await thread.send("开始");
    await thread.whenIdle();
    const events = await log.readAll();
    expect(received(events, 1).map((e) => e.text)).toEqual(["开始"]);
    const second = received(events, 2).map((e) => e.text);
    expect(second).toHaveLength(3);
    expect(second[0]).toBe("到点：写日报");
    expect(second[1]).toContain("邮件到了"); // 外部来的件被包起来了
    expect(second[2]).toBe("还有这个");
  });

  it("a schedule item sent with mode steer still does not steer a running turn", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([hookTool(() => thread.send("到点了", { source: "schedule", mode: "steer" }))]);
    faux.setResponses([workCall("c1"), ...replies(2)]);
    thread = await createThread(cfg);
    await thread.send("开始");
    await thread.whenIdle();
    expect(received(await log.readAll(), 2).map((e) => e.text)).toEqual(["到点了"]);
  });

  it("one turn takes at most maxPerTurn items; the rest go to the next turn", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([
      hookTool(async () => {
        for (let i = 0; i < 25; i++) await thread.send(`事件${i}`, { source: "event" });
      }),
    ]);
    faux.setResponses([workCall("c1"), ...replies(3)]);
    thread = await createThread({ ...cfg, inbox: { debounceMs: 0, maxPerTurn: 20 } });
    await thread.send("开始");
    await thread.whenIdle();
    const events = await log.readAll();
    expect(received(events, 2)).toHaveLength(20);
    expect(received(events, 3).map((e) => e.text)).toEqual(["事件20", "事件21", "事件22", "事件23", "事件24"]);
  });

  it("abort during the debounce window stops the turn from starting; the message waits for the next send", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses(replies(2));
    const t = await createThread({ ...cfg, inbox: { debounceMs: 5000, maxWaitMs: 5000 } });
    await t.send("算了");
    const t0 = Date.now();
    t.abort();
    await t.whenIdle();
    expect(Date.now() - t0).toBeLessThan(1000); // 叫停后不用干等合并窗口
    expect((await log.readAll()).some((e) => e.type === "turn/start")).toBe(false);
    await t.send("新问题");
    await t.whenIdle();
    const events = await log.readAll();
    expect(events.filter((e) => e.type === "turn/start")).toHaveLength(1);
    expect(received(events, 1).map((e) => e.text)).toEqual(["算了", "新问题"]);
  }, 15_000); // 后半段"新问题"正常等满 5 秒合并窗口

  it("after an abort, items from other sources are still processed", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([
      hookTool(async () => {
        await thread.send("到点：喝水", { source: "schedule" });
        thread.abort();
      }),
    ]);
    faux.setResponses([workCall("c1"), ...replies(2)]);
    thread = await createThread(cfg);
    await thread.send("开始");
    await thread.whenIdle();
    const events = await log.readAll();
    expect(received(events, 2).map((e) => e.text)).toEqual(["到点：喝水"]);
    expect(events.filter((e) => e.type === "turn/end").map((e) => (e as { stop: string }).stop)).toEqual(["aborted", "done"]);
  });

  it("re-queued schedule items run after resuming a turn that ended aborted", async () => {
    const path = await tempLogPath();
    const raw = await openJsonlEventLog(path, key);
    await raw.append({ type: "inbox/queued", source: "owner", text: "开始", external: false, mode: "steer" });
    await raw.append({ type: "inbox/received", source: "owner", text: "开始", external: false, mode: "steer", queuedSeq: 1 }, { turn: 1 });
    await raw.append({ type: "turn/start" }, { turn: 1 });
    await raw.append({ type: "inbox/queued", source: "schedule", text: "到点：喝水", external: false, mode: "followUp" });
    await raw.append({ type: "llm/request", model: "m", snapshotSeq: 0, upToSeq: 3 }, { turn: 1, step: 1 });
    await raw.append({ type: "llm/response", message: fauxAssistantMessage("", { stopReason: "aborted" }) }, { turn: 1, step: 1 });
    const { faux, log, cfg } = await harness(undefined, path);
    faux.setResponses(replies(1));
    const t = await createThread(cfg);
    await t.whenIdle();
    expect(received(await log.readAll(), 2).map((e) => e.text)).toEqual(["到点：喝水"]);
  });

  it("a msgId whose log write failed can be delivered again", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses(replies(1));
    let failOnce = true;
    const flaky = {
      ...log,
      key: log.key,
      lastSeq: () => log.lastSeq(),
      readAll: () => log.readAll(),
      append: (b: Parameters<typeof log.append>[0], at?: Parameters<typeof log.append>[1]) => {
        if (failOnce && b.type === "inbox/queued") {
          failOnce = false;
          return Promise.reject(new Error("磁盘满了"));
        }
        return log.append(b, at);
      },
    };
    const t = await createThread({ ...cfg, log: flaky });
    await expect(t.send("提醒", { msgId: "job:1:x" })).rejects.toThrow("磁盘满了");
    expect(await t.send("提醒", { msgId: "job:1:x" })).toBe(true);
    await t.whenIdle();
    expect(received(await log.readAll()).map((e) => e.text)).toEqual(["提醒"]);
  });
});
