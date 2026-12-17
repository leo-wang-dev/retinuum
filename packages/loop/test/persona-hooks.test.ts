import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createThread, type ToolContext, type ToolDefinition } from "../src/index.ts";
import { harness, types } from "./helpers.ts";

describe("hooks the persona layer needs", () => {
  it("tools see whether the current turn is tainted", async () => {
    const seen: (boolean | undefined)[] = [];
    const ids: (string | undefined)[] = [];
    const probe: ToolDefinition = {
      tool: { name: "probe", description: "p", parameters: obj({}) },
      idempotent: true,
      async execute(_a, ctx: ToolContext) {
        seen.push(ctx.tainted);
        ids.push(ctx.callId);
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
    expect(ids).toEqual(["a", "b"]); // 工具拿得到调用编号，可以当去重键
  });
});
