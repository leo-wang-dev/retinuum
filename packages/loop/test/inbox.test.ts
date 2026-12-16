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

  it("non-owner items wait for the next turn; the next turn takes them by priority", async () => {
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
    expect(received(events, 2).map((e) => e.text)).toEqual(["还有这个", "邮件到了", "到点：写日报"]);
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
});
