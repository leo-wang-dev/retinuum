import type { AssistantMessage } from "@earendil-works/pi-ai";
import { openJsonlEventLog } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { contextTokens, estimateTokens, stamp } from "../src/index.ts";
import { key, tempLogPath } from "./helpers.ts";

const reply = (usage: Partial<AssistantMessage["usage"]>): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  api: "faux",
  provider: "faux",
  model: "m",
  stopReason: "stop",
  timestamp: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...usage },
});

describe("token estimate", () => {
  it("estimates Chinese by character", () => {
    expect(estimateTokens("你好世界")).toBe(4);
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("你好，ab")).toBe(4);
  });

  it("estimates from projected text when there is no response yet", async () => {
    const log = await openJsonlEventLog(await tempLogPath(), key);
    await log.append({ type: "context/snapshot", systemPrompt: "", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "你好世界", external: false, mode: "steer" });
    const events = await log.readAll();
    expect(contextTokens(events, log.lastSeq(), [])).toBe(estimateTokens(`${stamp(events[1]!.ts, "UTC")} 你好世界`)); // 投影里带收到的时间
  });

  it("uses last usage plus estimate of newer events", async () => {
    const log = await openJsonlEventLog(await tempLogPath(), key);
    await log.append({ type: "context/snapshot", systemPrompt: "", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "hi", external: false, mode: "steer" });
    await log.append({ type: "llm/response", message: reply({ input: 900, cacheRead: 100, output: 50 }) });
    await log.append({ type: "tool/result", callId: "c1", name: "echo", content: [{ type: "text", text: "x".repeat(400) }], isError: false });
    expect(contextTokens(await log.readAll(), log.lastSeq(), [])).toBe(1050 + 100);
  });

  it("falls back to full estimate after clearing", async () => {
    const log = await openJsonlEventLog(await tempLogPath(), key);
    await log.append({ type: "context/snapshot", systemPrompt: "", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "hi", external: false, mode: "steer" });
    await log.append({ type: "llm/response", message: reply({ input: 5000 }) });
    await log.append({ type: "context/cleared", seqs: [] });
    expect(contextTokens(await log.readAll(), log.lastSeq(), [])).toBeLessThan(100);
  });
});
