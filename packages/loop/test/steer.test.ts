import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import type { HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { createThread, projectContext, type ThreadRunner, type ToolDefinition } from "../src/index.ts";
import { harness, types } from "./helpers.ts";

/** 执行时回调 during() 的工具，用来在"工具执行中"这个时刻做事。 */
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

describe("steer / followUp / abort", () => {
  it("steer lands before next model call", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([hookTool(() => thread.send("改主意", { mode: "steer" }))]);
    faux.setResponses([workCall("c1"), fauxAssistantMessage("好的，按新的来")]);
    thread = await createThread(cfg);
    await thread.send("开始干活");
    expect(await thread.whenIdle()).toBe("done");

    const events = await log.readAll();
    const t = events.map((e) => e.type);
    const result = t.indexOf("tool/result");
    const steer = events.findIndex((e) => e.type === "inbox/received" && e.text === "改主意");
    const secondRequest = t.lastIndexOf("llm/request");
    expect(result).toBeLessThan(steer);
    expect(steer).toBeLessThan(secondRequest);
    expect(t.filter((x) => x === "turn/start")).toHaveLength(1);

    const req = events[secondRequest] as Extract<HarnessEvent, { type: "llm/request" }>;
    const roles = projectContext(events, req.upToSeq, []).messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "toolResult", "user"]);
  });

  it("steer after the last model call starts a new turn", async () => {
    let thread!: ThreadRunner;
    let fired = false;
    const { faux, log, cfg } = await harness();
    faux.setResponses([
      fauxAssistantMessage("第一轮回答"),
      fauxAssistantMessage("第二轮回答"),
    ]);
    thread = await createThread(cfg);
    thread.subscribe((e) => {
      if (!fired && e.type === "logged" && e.event.type === "llm/response") {
        fired = true;
        void thread.send("再补一句", { mode: "steer" });
      }
    });
    await thread.send("问题");
    expect(await thread.whenIdle()).toBe("done");
    const events = await log.readAll();
    expect(events.filter((e) => e.type === "turn/end")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "turn/end", turn: 2 });
  });

  it("followUp waits for turn end", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([hookTool(() => thread.send("下一件事", { mode: "followUp" }))]);
    faux.setResponses([workCall("c1"), fauxAssistantMessage("第一件做完"), fauxAssistantMessage("第二件做完")]);
    thread = await createThread(cfg);
    await thread.send("第一件事");
    expect(await thread.whenIdle()).toBe("done");

    const events = await log.readAll();
    const firstEnd = events.findIndex((e) => e.type === "turn/end");
    const follow = events.findIndex((e) => e.type === "inbox/received" && e.text === "下一件事");
    expect(firstEnd).toBeLessThan(follow);
    expect(events[follow]).toMatchObject({ turn: 2, mode: "followUp" });
    expect((await types(log)).filter((x) => x === "turn/start")).toHaveLength(2);
  });

  it("idle send starts a turn", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([fauxAssistantMessage("hi")]);
    const thread = await createThread(cfg);
    await thread.send("hello", { mode: "followUp" });
    expect(await thread.whenIdle()).toBe("done");
    const [queued, received] = await log.readAll();
    expect(queued).toMatchObject({ type: "inbox/queued", text: "hello" });
    expect(received).toMatchObject({ type: "inbox/received", text: "hello", turn: 1, queuedSeq: queued!.seq });
  });

  it("abort mid-stream", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([
      fauxAssistantMessage(fauxText("这是一段很长很长的回答，".repeat(50))),
      fauxAssistantMessage("新的一轮"),
    ]);
    const thread = await createThread(cfg);
    let aborted = false;
    thread.subscribe((e) => {
      if (e.type === "delta" && !aborted) {
        aborted = true;
        thread.abort();
      }
    });
    await thread.send("讲个长故事");
    expect(await thread.whenIdle()).toBe("aborted");
    const events = await log.readAll();
    expect(events.find((e) => e.type === "llm/response")).toMatchObject({ message: { stopReason: "aborted" } });
    expect(events.at(-1)).toMatchObject({ type: "turn/end", stop: "aborted" });

    await thread.send("算了，说点别的");
    expect(await thread.whenIdle()).toBe("done");
    expect((await log.readAll()).at(-1)).toMatchObject({ type: "turn/end", stop: "done", turn: 2 });
  });

  it("abort during a tool batch leaves no call without a result", async () => {
    let thread!: ThreadRunner;
    let runs = 0;
    const { faux, log, cfg } = await harness([
      hookTool(() => {
        runs++;
        thread.abort();
      }),
    ]);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("work", {}, { id: "a" }), fauxToolCall("work", {}, { id: "b" })], {
        stopReason: "toolUse",
      }),
    ]);
    thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("aborted");
    expect(runs).toBe(1);
    const events = await log.readAll();
    const results = events.filter((e) => e.type === "tool/result");
    expect(results.map((r) => [r.callId, r.isError])).toEqual([
      ["a", false],
      ["b", true],
    ]);
    expect(events.filter((e) => e.type === "llm/request")).toHaveLength(1);
  });

  it("abort leaves queued messages for the next send", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([
      hookTool(async () => {
        await thread.send("排队的", { mode: "followUp" });
        thread.abort();
      }),
    ]);
    faux.setResponses([workCall("c1"), fauxAssistantMessage("处理排队的"), fauxAssistantMessage("处理新的")]);
    thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("aborted");
    expect((await log.readAll()).some((e) => e.type === "inbox/received" && e.text === "排队的")).toBe(false);

    await thread.send("新的");
    await thread.whenIdle();
    const inbox = (await log.readAll()).filter((e) => e.type === "inbox/received").map((e) => e.text);
    // 叫停后再发一条：和排队的合成一轮，同是主人的消息，按到达顺序
    expect(inbox).toEqual(["go", "排队的", "新的"]);
    expect((await log.readAll()).filter((e) => e.type === "turn/start")).toHaveLength(2);
  });

  it("a message sent right after abort is handled, not left waiting", async () => {
    let thread!: ThreadRunner;
    const { faux, log, cfg } = await harness([
      hookTool(() => {
        thread.abort();
        void thread.send("新消息");
      }),
    ]);
    faux.setResponses([workCall("c1"), fauxAssistantMessage("收到新消息")]);
    thread = await createThread(cfg);
    await thread.send("开始");
    await thread.whenIdle();
    const events = await log.readAll();
    expect(events.filter((e) => e.type === "turn/end").map((e) => (e as { stop: string }).stop)).toEqual(["aborted", "done"]);
    expect(events.find((e) => e.type === "inbox/received" && e.text === "新消息")).toMatchObject({ turn: 2 });
  });
});
