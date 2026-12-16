import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { createThread, repeatCount, spentToday } from "../src/index.ts";
import { harness, key, withCost } from "./helpers.ts";

const echo = (id: string, text = "same") =>
  fauxAssistantMessage(fauxToolCall("echo", { text }, { id }), { stopReason: "toolUse" });

function charged(ts: string, usd: number): HarnessEvent {
  return { type: "budget/charged", usd, inputTokens: 0, outputTokens: 0, model: "m", seq: 0, ts, ...key };
}

function call(name: string, args: unknown): HarnessEvent {
  return { type: "tool/call", callId: "x", name, args, seq: 0, ts: "", ...key };
}

describe("gates", () => {
  it("budget stops before next request", async () => {
    const { faux, log, cfg } = await harness();
    cfg.llm = withCost(cfg.llm, 0.006);
    cfg.budget = { dailyUsd: 0.01, timezone: "Asia/Shanghai" };
    faux.setResponses([echo("c1", "a"), echo("c2", "b"), fauxAssistantMessage("never")]);
    const thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("budget");

    const events = await log.readAll();
    expect(events.filter((e) => e.type === "llm/request")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "turn/end", stop: "budget" });
    const started = events.filter((e) => e.type === "tool/started").map((e) => e.callId);
    const results = events.filter((e) => e.type === "tool/result").map((e) => e.callId);
    expect(results).toEqual(expect.arrayContaining(started));
  });

  it("budget already spent ends the turn without calling the model", async () => {
    const { faux, log, cfg } = await harness();
    cfg.llm = withCost(cfg.llm, 0.02);
    cfg.budget = { dailyUsd: 0.01, timezone: "Asia/Shanghai" };
    faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
    const thread = await createThread(cfg);
    await thread.send("first");
    expect(await thread.whenIdle()).toBe("done");
    await thread.send("second");
    expect(await thread.whenIdle()).toBe("budget");
    expect((await log.readAll()).filter((e) => e.type === "llm/request")).toHaveLength(1);
  });

  it("budget resets at local midnight", () => {
    // 上海 23:59 = UTC 15:59；上海 00:01 = UTC 16:01
    const events = [charged("2026-12-07T15:59:00.000Z", 1), charged("2026-12-07T16:01:00.000Z", 2)];
    expect(spentToday(events, "Asia/Shanghai", new Date("2026-12-07T15:59:30.000Z"))).toBe(1);
    expect(spentToday(events, "Asia/Shanghai", new Date("2026-12-07T16:05:00.000Z"))).toBe(2);
    expect(spentToday(events, "UTC", new Date("2026-12-07T16:05:00.000Z"))).toBe(3);
  });

  it("max steps", async () => {
    const { faux, log, cfg } = await harness();
    cfg.limits = { maxSteps: 2 };
    faux.setResponses([echo("c1", "a"), echo("c2", "b"), echo("c3", "c")]);
    const thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("max_steps");
    const events = await log.readAll();
    expect(events.filter((e) => e.type === "llm/request")).toHaveLength(2);
    expect(events.filter((e) => e.type === "tool/result")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "turn/end", stop: "max_steps" });
  });

  it("repeatCount counts consecutive identical calls", () => {
    const evs = [call("echo", { a: 1, b: 2 }), call("read", {}), call("echo", { b: 2, a: 1 }), call("echo", { a: 1, b: 2 })];
    expect(repeatCount(evs, "echo", { a: 1, b: 2 })).toBe(2);
    expect(repeatCount(evs, "read", {})).toBe(0);
    expect(repeatCount([], "echo", {})).toBe(0);
  });

  it("repeat warn at 3, stop at 20", async () => {
    const { faux, log, cfg } = await harness();
    let executed = 0;
    const base = cfg.tools[0]!;
    cfg.tools = [{ ...base, execute: async (a, c) => (executed++, base.execute(a, c)) }];
    faux.setResponses(Array.from({ length: 25 }, (_, i) => echo(`c${i + 1}`)));
    const thread = await createThread(cfg);
    await thread.send("go");
    expect(await thread.whenIdle()).toBe("loop_detected");

    const events = await log.readAll();
    const notices = events.filter((e) => e.type === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.type === "notice" && notices[0]!.text).toContain("重复");
    const third = events.findIndex((e) => e.type === "tool/result" && e.callId === "c3");
    expect(events[third + 1]!.type).toBe("notice");

    expect(executed).toBe(19);
    const last = events.filter((e) => e.type === "tool/result").at(-1)!;
    expect(last).toMatchObject({ callId: "c20", isError: true });
    expect(events.some((e) => e.type === "tool/started" && e.callId === "c20")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn/end", stop: "loop_detected" });
  });

  it("notice waits until the whole batch has results", async () => {
    const { faux, log, cfg } = await harness();
    cfg.limits = { repeatWarn: 2 };
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("echo", { text: "x" }, { id: "a" }), fauxToolCall("echo", { text: "x" }, { id: "b" }), fauxToolCall("echo", { text: "y" }, { id: "c" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("ok"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("go");
    await thread.whenIdle();
    const t = (await log.readAll()).map((e) => (e.type === "tool/result" ? `result:${e.callId}` : e.type));
    expect(t.indexOf("notice")).toBeGreaterThan(t.indexOf("result:c"));
  });
});
