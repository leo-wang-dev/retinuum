import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  normalizeContext,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createLlmClient, openJsonlEventLog, type ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { projectContext, rebuildRequest, stamp } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const tools: Tool[] = [{ name: "read", description: "read a file", parameters: { type: "object", properties: {} } }];

async function tempLog() {
  const dir = await mkdtemp(join(tmpdir(), "retinuum-proj-"));
  return openJsonlEventLog(join(dir, "t.jsonl"), key);
}

function setup() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const sent: TranscriptContext[] = [];
  return { faux, llm: createLlmClient(models, faux.getModel()), sent };
}

describe("projectContext", () => {
  it("projects inbox, response and tool results in order", async () => {
    const log = await tempLog();
    await log.append({ type: "context/snapshot", systemPrompt: "you are main", toolNames: ["read"] });
    await log.append({ type: "inbox/received", source: "owner", text: "读 a.txt", external: false, mode: "steer" });
    await log.append({ type: "turn/start" });
    await log.append({ type: "llm/response", message: fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }, { id: "c1" }), { stopReason: "toolUse" }) });
    await log.append({ type: "tool/call", callId: "c1", name: "read", args: { path: "a.txt" } });
    await log.append({ type: "tool/started", callId: "c1" });
    await log.append({ type: "tool/result", callId: "c1", name: "read", content: [{ type: "text", text: "hello" }], isError: false });
    await log.append({ type: "budget/charged", usd: 0, inputTokens: 1, outputTokens: 1, model: "m" });
    await log.append({ type: "llm/response", message: fauxAssistantMessage("内容是 hello") });

    const ctx = projectContext(await log.readAll(), log.lastSeq(), tools);
    expect(ctx.systemPrompt).toBe("you are main");
    expect(ctx.tools).toEqual(tools);
    expect(ctx.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(ctx.messages[2]).toMatchObject({ role: "toolResult", toolCallId: "c1", toolName: "read", isError: false });
  });

  it("renders notice as a user message with system prefix", async () => {
    const log = await tempLog();
    await log.append({ type: "context/snapshot", systemPrompt: "p", toolNames: [] });
    await log.append({ type: "notice", text: "你在原地打转" });
    const ctx = projectContext(await log.readAll(), log.lastSeq(), []);
    expect(ctx.messages[0]).toMatchObject({ role: "user", content: "[系统提示] 你在原地打转" });
  });

  it("skips failed model responses", async () => {
    const log = await tempLog();
    await log.append({ type: "context/snapshot", systemPrompt: "p", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "hi", external: false, mode: "steer" });
    await log.append({ type: "llm/response", message: fauxAssistantMessage([], { stopReason: "error", errorMessage: "500" }) });
    await log.append({ type: "llm/response", message: fauxAssistantMessage([], { stopReason: "aborted" }) });
    const ctx = projectContext(await log.readAll(), log.lastSeq(), []);
    expect(ctx.messages.map((m) => m.role)).toEqual(["user"]);
  });

  it("uses latest snapshot before upToSeq", async () => {
    const log = await tempLog();
    await log.append({ type: "context/snapshot", systemPrompt: "old", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "hi", external: false, mode: "steer" });
    const cut = log.lastSeq();
    await log.append({ type: "context/snapshot", systemPrompt: "new", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "later", external: false, mode: "steer" });

    const events = await log.readAll();
    expect(projectContext(events, cut, []).systemPrompt).toBe("old");
    expect(projectContext(events, cut, []).messages).toHaveLength(1);
    expect(projectContext(events, log.lastSeq(), []).systemPrompt).toBe("new");
  });
});

describe("rebuildRequest", () => {
  it("rebuildRequest equals what was sent", async () => {
    const { faux, llm, sent } = setup();
    faux.setResponses([
      (ctx) => {
        sent.push(structuredClone(ctx));
        return fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }, { id: "c1" }), { stopReason: "toolUse" });
      },
      (ctx) => {
        sent.push(structuredClone(ctx));
        return fauxAssistantMessage(fauxText("done"));
      },
    ]);
    const log = await tempLog();
    const snap = await log.append({ type: "context/snapshot", systemPrompt: "you are main", toolNames: ["read"] });
    await log.append({ type: "inbox/received", source: "owner", text: "读 a.txt", external: false, mode: "steer" });

    const requestSeqs: number[] = [];
    for (let step = 0; step < 2; step++) {
      const upToSeq = log.lastSeq();
      const req = await log.append({ type: "llm/request", model: llm.modelId, snapshotSeq: snap.seq, upToSeq });
      requestSeqs.push(req.seq);
      const message = await llm.call(projectContext(await log.readAll(), upToSeq, tools), {});
      await log.append({ type: "llm/response", message });
      if (step === 0) {
        await log.append({ type: "tool/call", callId: "c1", name: "read", args: { path: "a.txt" } });
        await log.append({ type: "tool/started", callId: "c1" });
        await log.append({ type: "tool/result", callId: "c1", name: "read", content: [{ type: "text", text: "hello" }], isError: false });
      }
    }

    const events = await log.readAll();
    for (const [i, seq] of requestSeqs.entries()) {
      expect(normalizeContext(rebuildRequest(events, seq, tools))).toEqual(sent[i]);
    }
  });

  it("rejects a seq that is not an llm/request", async () => {
    const log = await tempLog();
    await log.append({ type: "turn/start" });
    const events = await log.readAll();
    expect(() => rebuildRequest(events, 1, [])).toThrow(/llm\/request/);
  });

  it("skips empty replies cut off by the length limit", async () => {
    const log = await openJsonlEventLog(join(await mkdtemp(join(tmpdir(), "rt-proj-")), "a.jsonl"), key);
    await log.append({ type: "context/snapshot", systemPrompt: "p", toolNames: [] });
    await log.append({ type: "inbox/received", source: "owner", text: "hi", external: false, mode: "steer" });
    await log.append({ type: "llm/response", message: fauxAssistantMessage([], { stopReason: "length" }) });
    const ctx = projectContext(await log.readAll(), log.lastSeq(), []);
    expect(ctx.messages.map((m) => m.role)).toEqual(["user"]);
  });

  it("received messages carry the time they arrived, in the timezone recorded in the snapshot, identical on every projection", async () => {
    const log = await openJsonlEventLog(join(await mkdtemp(join(tmpdir(), "rt-stamp-")), "t.jsonl"), { persona: "main", thread: "t", trust: { kind: "owner", id: "o" } });
    await log.append({ type: "inbox/received", source: "owner", text: "三天后提醒我", external: false, mode: "steer" }); // 先于本轮快照落盘
    await log.append({ type: "context/snapshot", systemPrompt: "", toolNames: [], timezone: "Asia/Shanghai" });
    const events = await log.readAll();
    const first = projectContext(events, log.lastSeq(), []).messages[0]!;
    expect(first.content).toBe(`${stamp(events[0]!.ts, "Asia/Shanghai")} 三天后提醒我`);
    expect(projectContext(events, log.lastSeq(), []).messages[0]!.content).toBe(first.content);
  });

  it("stamp is a fixed format, not the host's locale or zone; offsets follow DST", () => {
    expect(stamp("2026-12-23T01:05:00Z", "Asia/Shanghai")).toBe("[2026-12-23 周三 09:05 +08:00]");
    expect(stamp("2026-12-23T01:05:00Z", "UTC")).toBe("[2026-12-23 周三 01:05 +00:00]");
    expect(stamp("2026-12-23T01:05:00Z", "America/New_York")).toBe("[2026-12-22 周二 20:05 -05:00]");
    expect(stamp("2026-07-01T01:05:00Z", "America/New_York")).toBe("[2026-06-30 周二 21:05 -04:00]");
    expect(stamp("2026-12-23T01:05:00Z", "Asia/Kolkata")).toBe("[2026-12-23 周三 06:35 +05:30]");
  });
});
