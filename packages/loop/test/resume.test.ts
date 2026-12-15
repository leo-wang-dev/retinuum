import { readFile, writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type { HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { INTERRUPTED_TEXT, createThread, planResume, type ToolDefinition } from "../src/index.ts";
import { harness, tempLogPath } from "./helpers.ts";

/** 计数工具：记录真正执行了几次。 */
function counter(name: string, idempotent: boolean) {
  let runs = 0;
  const def: ToolDefinition<{ text: string }> = {
    tool: { name, description: name, parameters: obj({ text: str() }) },
    idempotent,
    async execute({ text }) {
      runs++;
      return { content: [{ type: "text", text: `${name}:${text}` }] };
    },
  };
  return { def, runs: () => runs };
}

/** 模拟进程被杀：日志只保留到第一条满足条件的事件（含）。 */
async function cutAfter(path: string, pred: (e: HarnessEvent) => boolean) {
  const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
  const i = lines.findIndex((l) => pred(JSON.parse(l) as HarnessEvent));
  if (i < 0) throw new Error("cut point not found");
  await writeFile(path, lines.slice(0, i + 1).join("\n") + "\n");
}

/** 跑完整的一轮：模型先调一次工具，再回答 done。 */
async function fullTurn(toolName: string, idempotent: boolean) {
  const path = await tempLogPath();
  const { faux, cfg } = await harness([counter(toolName, idempotent).def], path);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(toolName, { text: "x" }, { id: "c1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const t = await createThread(cfg);
  await t.send("go");
  expect(await t.whenIdle()).toBe("done");
  return path;
}

/** "重启进程"：同一个日志文件上新开一个线程。 */
async function restart(path: string, toolName: string, idempotent: boolean, replies: string[]) {
  const tool = counter(toolName, idempotent);
  const { faux, log, cfg } = await harness([tool.def], path);
  faux.setResponses(replies.map((r) => fauxAssistantMessage(r)));
  const before = (await log.readAll()).length;
  const t = await createThread(cfg);
  const stop = await t.whenIdle();
  const events = await log.readAll();
  return { stop, events, added: events.slice(before), runs: tool.runs };
}

const results = (events: HarnessEvent[], callId: string) =>
  events.filter((e): e is Extract<HarnessEvent, { type: "tool/result" }> => e.type === "tool/result" && e.callId === callId);

describe("crash resume", () => {
  it("clean log does nothing", async () => {
    const path = await fullTurn("echo", true);
    const r = await restart(path, "echo", true, []);
    expect(r.stop).toBeUndefined();
    expect(r.added).toEqual([]);
  });

  it("request without response is retried", async () => {
    const path = await fullTurn("echo", true);
    await cutAfter(path, (e) => e.type === "llm/request" && e.step === 2);
    const r = await restart(path, "echo", true, ["done"]);
    expect(r.stop).toBe("done");
    expect(r.events.filter((e) => e.type === "llm/request" && e.step === 2)).toHaveLength(2);
    expect(r.runs()).toBe(0); // 第一步已完成的工具不重跑
    expect(r.events.at(-1)).toMatchObject({ type: "turn/end", stop: "done", turn: 1 });
  });

  it("idempotent started tool is rerun", async () => {
    const path = await fullTurn("echo", true);
    await cutAfter(path, (e) => e.type === "tool/started");
    const r = await restart(path, "echo", true, ["done"]);
    expect(r.runs()).toBe(1);
    expect(results(r.events, "c1")).toHaveLength(1);
    expect(results(r.events, "c1")[0]).toMatchObject({ isError: false });
    expect(r.events.at(-1)).toMatchObject({ type: "turn/end", stop: "done" });
  });

  it("non-idempotent started tool gets interrupted result", async () => {
    const path = await fullTurn("write", false);
    await cutAfter(path, (e) => e.type === "tool/started");
    const r = await restart(path, "write", false, ["done"]);
    expect(r.runs()).toBe(0);
    const [res] = results(r.events, "c1");
    expect(res).toMatchObject({ isError: true, content: [{ type: "text", text: INTERRUPTED_TEXT }] });
    expect(INTERRUPTED_TEXT).toBe("执行被中断，结果未知，请自行确认后再决定是否重试。");
    expect(r.events.at(-1)).toMatchObject({ type: "turn/end", stop: "done" });
  });

  it("call logged but not started runs normally", async () => {
    const path = await fullTurn("write", false);
    await cutAfter(path, (e) => e.type === "tool/call");
    const r = await restart(path, "write", false, ["done"]);
    expect(r.runs()).toBe(1);
    expect(r.events.filter((e) => e.type === "tool/call")).toHaveLength(1); // 不重复写 tool/call
    expect(results(r.events, "c1")[0]).toMatchObject({ isError: false });
  });

  it("final answer logged but turn not ended: closes turn without calling the model", async () => {
    const path = await fullTurn("echo", true);
    await cutAfter(path, (e) => e.type === "llm/response" && e.step === 2);
    const r = await restart(path, "echo", true, []);
    expect(r.stop).toBe("done");
    expect(r.added.map((e) => e.type)).toEqual(["turn/end"]);
  });

  it("crash before the first request starts step 1", async () => {
    const path = await fullTurn("echo", true);
    await cutAfter(path, (e) => e.type === "context/snapshot");
    const r = await restart(path, "echo", true, ["hello"]);
    expect(r.stop).toBe("done");
    expect(r.added.find((e) => e.type === "llm/request")).toMatchObject({ step: 1, turn: 1 });
  });

  it("resume then new messages start the next turn", async () => {
    const path = await fullTurn("echo", true);
    await cutAfter(path, (e) => e.type === "llm/request" && e.step === 2);
    const { faux, log, cfg } = await harness([counter("echo", true).def], path);
    faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("second")]);
    const t = await createThread(cfg);
    await t.send("next", { mode: "followUp" });
    expect(await t.whenIdle()).toBe("done");
    const ends = (await log.readAll()).filter((e) => e.type === "turn/end");
    expect(ends.map((e) => e.turn)).toEqual([1, 2]);
  });
});

describe("planResume", () => {
  it("classifies started calls by idempotency", async () => {
    const path = await fullTurn("write", false);
    await cutAfter(path, (e) => e.type === "tool/started");
    const events = (await readFile(path, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as HarnessEvent);
    expect(planResume(events, () => false)).toEqual({ kind: "tools", turn: 1, step: 1, rerun: [], interrupted: ["c1"], notStarted: [] });
    expect(planResume(events, () => true)).toEqual({ kind: "tools", turn: 1, step: 1, rerun: ["c1"], interrupted: [], notStarted: [] });
  });
});
