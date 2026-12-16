import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { HarnessEvent } from "@retinuum/core";
import { num as num_, obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createThread, type ThreadEvent, type ToolDefinition } from "../src/index.ts";
import { echoTool, harness, types } from "./helpers.ts";

const toolResults = async (events: HarnessEvent[]) =>
  events.filter((e): e is Extract<HarnessEvent, { type: "tool/result" }> => e.type === "tool/result");

describe("thread loop", () => {
  it("runs tool then answers", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }, { id: "c1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("say hi");
    expect(await thread.whenIdle()).toBe("done");
    expect(await types(log)).toEqual([
      "inbox/queued",
      "inbox/received",
      "turn/start",
      "context/snapshot",
      "llm/request",
      "llm/response",
      "budget/charged",
      "tool/call",
      "tool/started",
      "tool/result",
      "llm/request",
      "llm/response",
      "budget/charged",
      "turn/end",
    ]);
    const events = await log.readAll();
    const end = events.at(-1)!;
    expect(end).toMatchObject({ type: "turn/end", stop: "done", turn: 1 });
    expect(events.find((e) => e.type === "tool/result")).toMatchObject({ step: 1, isError: false });
  });

  it("writes snapshot only when the prefix changes", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
    const thread = await createThread(cfg);
    await thread.send("1");
    await thread.whenIdle();
    await thread.send("2");
    await thread.whenIdle();
    expect((await types(log)).filter((t) => t === "context/snapshot")).toHaveLength(1);
    expect((await log.readAll()).at(-1)).toMatchObject({ type: "turn/end", turn: 2 });
  });

  it("logs call before executing", async () => {
    const { faux, log, cfg } = await harness();
    let lastSeen: HarnessEvent | undefined;
    const probe: ToolDefinition = {
      tool: { name: "probe", description: "probe", parameters: { type: "object", properties: {} } },
      idempotent: true,
      async execute() {
        lastSeen = (await log.readAll()).at(-1);
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    cfg.tools = [probe];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("probe", {}, { id: "p1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    await thread.whenIdle();
    expect(lastSeen).toMatchObject({ type: "tool/started", callId: "p1" });
  });

  it("one failing tool among several", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("echo", { text: "a" }, { id: "c1" }),
          fauxToolCall("boom", {}, { id: "c2" }),
          fauxToolCall("echo", { text: "c" }, { id: "c3" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("done");
    const results = await toolResults(await log.readAll());
    expect(results.map((r) => [r.callId, r.isError])).toEqual([
      ["c1", false],
      ["c2", true],
      ["c3", false],
    ]);
    expect(JSON.stringify(results[1]!.content)).toContain("kaboom");
  });

  it("length stop fails all calls", async () => {
    const { faux, log, cfg } = await harness();
    let executed = 0;
    cfg.tools = [{ ...echoTool, execute: async (a, c) => (executed++, echoTool.execute(a, c)) }];
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("echo", { text: "a" }, { id: "c1" }), fauxToolCall("echo", { text: "b" }, { id: "c2" })],
        { stopReason: "length" },
      ),
      fauxAssistantMessage("shorter answer"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("done");
    const events = await log.readAll();
    expect(executed).toBe(0);
    expect(events.some((e) => e.type === "tool/started")).toBe(false);
    const results = await toolResults(events);
    expect(results.map((r) => r.isError)).toEqual([true, true]);
    expect(events.filter((e) => e.type === "llm/request")).toHaveLength(2);
  });

  it("unknown tool", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("nope", {}, { id: "c1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    await thread.whenIdle();
    const [r] = await toolResults(await log.readAll());
    expect(r!.isError).toBe(true);
    expect(JSON.stringify(r!.content)).toContain("echo");
    expect(JSON.stringify(r!.content)).toContain("boom");
  });

  it("tool/call records raw and coerced args", async () => {
    const { faux, log, cfg } = await harness();
    const num: ToolDefinition<{ n: number }> = {
      tool: { name: "num", description: "n", parameters: obj({ n: num_() }) },
      idempotent: true,
      async execute({ n }) {
        return { content: [{ type: "text", text: String(n + 1) }] };
      },
    };
    cfg.tools = [num];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("num", { n: "41" }, { id: "c1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    await thread.whenIdle();
    const events = await log.readAll();
    expect(events.find((e) => e.type === "tool/call")).toMatchObject({ args: { n: "41" }, parsedArgs: { n: 41 } });
    expect(JSON.stringify(events.find((e) => e.type === "tool/result"))).toContain('"42"');
  });

  it("invalid arguments become an error result", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("echo", { wrong: 1 }, { id: "c1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    await thread.whenIdle();
    const events = await log.readAll();
    expect(events.some((e) => e.type === "tool/started")).toBe(false);
    expect((await toolResults(events))[0]!.isError).toBe(true);
  });

  it("model error ends the turn with error", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "upstream 500" })]);
    const thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("error");
    expect((await log.readAll()).at(-1)).toMatchObject({ type: "turn/end", stop: "error", error: "upstream 500" });
  });

  it("deltas are not logged", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([fauxAssistantMessage(fauxText("hello there, this is streamed"))]);
    const thread = await createThread(cfg);
    const seen: ThreadEvent[] = [];
    thread.subscribe((e) => seen.push(e));
    await thread.send("go");
    await thread.whenIdle();
    expect(seen.some((e) => e.type === "delta")).toBe(true);
    expect(seen.filter((e) => e.type === "logged")).toHaveLength((await log.readAll()).length);
    expect(seen.at(-1)).toEqual({ type: "idle" });
    expect(await types(log)).not.toContain("delta");
  });
});
