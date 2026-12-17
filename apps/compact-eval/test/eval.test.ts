import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, type Context } from "@earendil-works/pi-ai";
import { createLlmClient, openJsonlEventLog } from "@retinuum/core";
import { SUMMARY_SECTIONS } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { buildLog, judge, loadFixtures, runFixture, type Fixture } from "../src/eval.ts";

const key = { persona: "main", thread: "eval", trust: { kind: "owner" as const, id: "eval" } };

const fx: Fixture = {
  name: "mini",
  systemPrompt: "你是私人助理。",
  turns: [
    { owner: "查一下端口" },
    { tool: { name: "bash", args: { cmd: "ss -ltnp" }, result: "legacy-proxy pid=3391", pad: 200 } },
    { assistant: "是 legacy-proxy 占着。" },
    { owner: "好，先这样" },
    { tool: { name: "bash", args: { cmd: "uptime" }, result: "up 3 days", pad: 200 } },
    { assistant: "收到。" },
  ],
  questions: [{ id: "pid", kind: "工具输出里的数字", q: "占端口的进程 pid 是多少？", expect: ["3391"] }],
};

describe("compact eval", () => {
  it("judge matches any expected string, ignoring spaces and case", () => {
    expect(judge(["CZ 3456"], "航班是 cz3456").correct).toBe(true);
    expect(judge(["3391"], "不知道").correct).toBe(false);
  });

  it("buildLog writes turns, tool events and padding", async () => {
    const log = await openJsonlEventLog(join(await mkdtemp(join(tmpdir(), "rt-eval-")), "a.jsonl"), key);
    await buildLog(log, fx, ["bash", "history_read"]);
    const ev = await log.readAll();
    expect(ev.filter((e) => e.type === "turn/end")).toHaveLength(2);
    expect(ev.filter((e) => e.type === "tool/started")).toHaveLength(2);
    const r = ev.find((e) => e.type === "tool/result");
    expect(r?.type === "tool/result" && r.content[0]?.type === "text" && r.content[0].text.split("\n").length).toBe(201);
    // 合成的回复带估算用量，压缩阈值才算得准
    const res = ev.filter((e) => e.type === "llm/response");
    expect(res.at(-1)?.type === "llm/response" && res.at(-1)!.message.usage.input).toBeGreaterThan(1000);
  });

  it("runFixture compacts once, then asks each question on a copy", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const summary = SUMMARY_SECTIONS.map((h) => `${h}\n- 无`).join("\n");
    faux.setResponses(
      Array.from({ length: 20 }, () => (ctx: Context) => {
        const last = String(ctx.messages.at(-1)?.content);
        if (last.includes("<对话记录>")) return fauxAssistantMessage(summary);
        if (last.includes("pid")) return fauxAssistantMessage("是 3391");
        return fauxAssistantMessage("好");
      }),
    );
    const report = await runFixture(createLlmClient(models, faux.getModel()), fx, await mkdtemp(join(tmpdir(), "rt-eval-")));
    expect(report.compaction.fallback).toBe(false);
    expect(report.compaction.tokensBefore).toBeGreaterThan(report.compaction.tokensAfter);
    expect(report.verdicts).toEqual([expect.objectContaining({ id: "pid", correct: true, inSummary: false, inTail: false })]);
  });

  it("shipped fixtures are well formed", async () => {
    const all = await loadFixtures(join(import.meta.dirname, "../fixtures"));
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const f of all) {
      expect(f.questions.length).toBeGreaterThanOrEqual(10);
      const text = JSON.stringify(f.turns);
      for (const q of f.questions) expect(q.expect.some((x) => text.includes(x)), `${f.name}/${q.id}`).toBe(true);
    }
  });

  it("no planted fact survives in the verbatim tail of shipped fixtures", async () => {
    const summary = SUMMARY_SECTIONS.map((h) => `${h}\n- 无`).join("\n");
    for (const f of await loadFixtures(join(import.meta.dirname, "../fixtures"))) {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses(
        Array.from({ length: 40 }, () => (ctx: Context) =>
          fauxAssistantMessage(String(ctx.messages.at(-1)?.content).includes("<对话记录>") ? summary : "不知道"),
        ),
      );
      const r = await runFixture(createLlmClient(models, faux.getModel()), f, await mkdtemp(join(tmpdir(), "rt-eval-")));
      expect(r.verdicts.filter((v) => v.inTail).map((v) => v.id), f.name).toEqual([]);
      expect(r.compaction.tokensAfter).toBeLessThan(r.compaction.tokensBefore * 0.5);
    }
  }, 30_000); // 单跑 1.4s；整套并行时（记忆包会起真的 claude-mem）会超过默认 5s
});
