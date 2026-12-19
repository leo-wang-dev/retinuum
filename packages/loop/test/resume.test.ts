import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { groupAlive, type HarnessEvent } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { INTERRUPTED_TEXT, KILLED_NOTE, createThread, isIdempotent, lastTurn, planResume, type ToolDefinition } from "../src/index.ts";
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
    expect(INTERRUPTED_TEXT).toBe("助理进程重启，这个调用被中断，结果未知：命令可能执行了一部分，原输出已丢失。");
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

describe("orphaned processes", () => {
  it("a still-running process group of an interrupted call is killed on resume", async () => {
    // 工具起了一个独立进程组并上报，然后"进程被杀"：日志停在 tool/process 之后，那个进程组还活着
    let pgid = 0;
    const spawner: ToolDefinition<{ text: string }> = {
      tool: { name: "run", description: "run", parameters: obj({ text: str() }) },
      idempotent: false,
      async execute(_a, ctx) {
        const startedAt = Date.now();
        const child = spawn("bash", ["-lc", "sleep 30"], { detached: true, stdio: "ignore" });
        child.unref();
        pgid = child.pid!;
        await ctx.onProcess?.({ pgid, command: "bash -lc sleep 30", startedAt });
        return { content: [{ type: "text", text: "started" }] };
      },
    };
    const path = await tempLogPath();
    const first = await harness([spawner], path);
    first.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("run", { text: "x" }, { id: "c1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const t = await createThread(first.cfg);
    await t.send("go");
    await t.whenIdle();
    await cutAfter(path, (e) => e.type === "tool/process");
    expect(groupAlive(pgid)).toBe(true);

    const r = await restart(path, "run", false, ["done"]);
    await new Promise((res) => setTimeout(res, 300));
    expect(groupAlive(pgid)).toBe(false);
    const [res] = results(r.events, "c1");
    expect(res).toMatchObject({ isError: true, content: [{ type: "text", text: INTERRUPTED_TEXT + KILLED_NOTE(pgid) }] });
    expect(KILLED_NOTE(pgid)).toContain(String(pgid));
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

  it("idempotency can depend on the call's arguments (a GET reruns, a POST does not)", async () => {
    const path = await fullTurn("write", false);
    await cutAfter(path, (e) => e.type === "tool/started");
    const events = (await readFile(path, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as HarnessEvent);
    const seen: unknown[] = [];
    planResume(events, (_n, args) => (seen.push(args), false));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(expect.objectContaining({}));
    expect(isIdempotent({ idempotent: (a: { method?: string }) => a.method !== "POST" } as never, { method: "POST" })).toBe(false);
    expect(isIdempotent({ idempotent: (a: { method?: string }) => a.method !== "POST" } as never, {})).toBe(true);
    expect(isIdempotent(undefined, {})).toBe(false);
  });

  it("handles very long logs without blowing the stack", () => {
    const events = Array.from({ length: 300_000 }, (_, i) => ({ seq: i + 1, type: "notice", text: "x", turn: 1 }) as unknown as HarnessEvent);
    events.push({ seq: 300_001, type: "turn/end", stop: "done", turn: 1 } as unknown as HarnessEvent);
    expect(planResume(events, () => true)).toEqual({ kind: "clean" });
    expect(lastTurn(events)).toBe(1);
  });

  it("a batch halted by loop detection stays halted after resume", async () => {
    const path = await tempLogPath();
    const tool = counter("echo", true);
    const first = await harness([tool.def], path);
    const same = (id: string) => fauxToolCall("echo", { text: "x" }, { id });
    first.faux.setResponses([fauxAssistantMessage([same("a"), same("b"), same("c")], { stopReason: "toolUse" })]);
    const t = await createThread({ ...first.cfg, limits: { repeatStop: 2 } });
    await t.send("go");
    expect(await t.whenIdle()).toBe("loop_detected");
    // 被杀在第二个调用（触发打转）的结果写完之后、第三个调用记日志之前
    await cutAfter(path, (e) => e.type === "tool/result" && e.callId === "b");
    const again = await harness([counter("echo", true).def], path);
    const t2 = await createThread({ ...again.cfg, limits: { repeatStop: 2 } });
    expect(await t2.whenIdle()).toBe("loop_detected");
    const events = await again.log.readAll();
    expect(results(events, "c")[0]).toMatchObject({ isError: true, content: [{ type: "text", text: "本轮已停止，未执行。" }] });
    expect(events.some((e) => e.type === "tool/started" && e.callId === "c")).toBe(false);
  });

  it("max_steps is checked when resuming into the next step", async () => {
    const path = await fullTurn("echo", true);
    await cutAfter(path, (e) => e.type === "tool/result");
    const { faux, log, cfg } = await harness([counter("echo", true).def], path);
    faux.setResponses([fauxAssistantMessage("不该被调用")]);
    const t = await createThread({ ...cfg, limits: { maxSteps: 1 } });
    expect(await t.whenIdle()).toBe("max_steps");
    expect((await log.readAll()).filter((e) => e.type === "llm/request")).toHaveLength(1);
  });
});
