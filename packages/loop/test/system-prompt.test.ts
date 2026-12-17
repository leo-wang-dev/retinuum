import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createThread } from "../src/index.ts";
import { harness } from "./helpers.ts";

describe("systemPrompt as a function", () => {
  it("is read at each turn start; a new snapshot only when the text changed", async () => {
    const { faux, log, cfg } = await harness();
    let prompt = "目录 v1";
    faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b"), fauxAssistantMessage("c")]);
    const thread = await createThread({ ...cfg, systemPrompt: () => prompt });
    await thread.send("一");
    await thread.whenIdle();
    await thread.send("二");
    await thread.whenIdle();
    prompt = "目录 v2";
    await thread.send("三");
    await thread.whenIdle();
    const snaps = (await log.readAll()).filter((e) => e.type === "context/snapshot").map((e) => (e.type === "context/snapshot" ? e.systemPrompt : ""));
    expect(snaps).toEqual(["目录 v1", "目录 v2"]);
    const lastReq = (await log.readAll()).findLast((e) => e.type === "llm/request");
    expect(JSON.stringify(lastReq)).not.toContain("目录 v1");
  });
});
