import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createThread, type ToolContext, type ToolDefinition } from "../src/index.ts";
import { harness, types } from "./helpers.ts";

describe("hooks the persona layer needs", () => {
  it("tools see whether the current turn is tainted", async () => {
    const seen: (boolean | undefined)[] = [];
    const probe: ToolDefinition = {
      tool: { name: "probe", description: "p", parameters: obj({}) },
      idempotent: true,
      async execute(_a, ctx: ToolContext) {
        seen.push(ctx.tainted);
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    const { faux, cfg } = await harness([probe]);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("probe", {}, { id: "a" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("1"),
      fauxAssistantMessage(fauxToolCall("probe", {}, { id: "b" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("2"),
    ]);
    const thread = await createThread(cfg);
    await thread.send("主人的话");
    await thread.whenIdle();
    await thread.send("网页说的", { source: "event", external: true });
    await thread.whenIdle();
    expect(seen).toEqual([false, true]);
  });

  it("budget can be judged by an outside ledger (e.g. the whole persona, delegated work included)", async () => {
    const { faux, log, cfg } = await harness();
    faux.setResponses([fauxAssistantMessage("不该跑到这里")]);
    const thread = await createThread({ ...cfg, budget: { dailyUsd: 1, timezone: "Asia/Shanghai", spentToday: () => 5 } });
    await thread.send("hi");
    expect(await thread.whenIdle()).toBe("budget");
    expect(await types(log)).not.toContain("llm/request");
  });
});
