import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { decide } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { createPersona, delegateTool, householdDirectory, loadPersonas, personaProposeTool, reportTool, spawnTool, type Household } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const ctx = (tainted: boolean) => ({ cwd: "/", signal: new AbortController().signal, key, tainted });
const text = (o: { content: { type: string; text?: string }[] }) => o.content.map((c) => c.text ?? "").join("");

/** 记下调用的假 household。 */
function fake(fail?: string) {
  const calls: unknown[][] = [];
  const h = {
    personas: () => [{ id: "main", name: "主分身", instructions: "" }, { id: "travel", name: "旅行助理", instructions: "订票" }],
    async delegate(...a: unknown[]) { calls.push(["delegate", ...a]); if (fail) throw new Error(fail); return "j1"; },
    async report(...a: unknown[]) { calls.push(["report", ...a]); },
    async spawn(...a: unknown[]) { calls.push(["spawn", ...a]); if (fail) throw new Error(fail); return "s1"; },
  } as unknown as Household;
  return { h, calls };
}

describe("householdDirectory", () => {
  it("lists the other personas as of now, so ones created later show up", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-dir-"));
    const home = { personas: () => loadPersonas(root) } as unknown as Household;
    expect(householdDirectory(home, "main")).toBe("");
    createPersona(root, { id: "travel", name: "旅行助理", instructions: "负责查航班\n第二行" });
    const d = householdDirectory(home, "main");
    expect(d).toContain("travel（旅行助理）：负责查航班");
    expect(d).toContain("delegate");
    expect(householdDirectory(home, "travel")).toContain("main（主分身）");
    expect(householdDirectory(home, "travel")).not.toContain("travel（");
  });
});

describe("persona tools", () => {
  it("delegate passes the caller's thread and taint; describes the other personas; refusals come back as errors", async () => {
    const { h, calls } = fake();
    const tool = delegateTool(h);
    expect(tool.tool.description).not.toContain("travel"); // 列表放系统提示词里每轮刷新，工具说明开线时就定死了
    const out = await tool.execute({ to: "travel", task: "查机票", context: "不坐红眼" }, ctx(true));
    expect(calls[0]).toEqual(["delegate", key, { to: "travel", task: "查机票", context: "不坐红眼", tainted: true }]);
    expect(text(out)).toContain("j1");
    expect(text(out)).toContain("不用等");
    const bad = await delegateTool(fake("这件活已经转了 3 手").h).execute({ to: "travel", task: "x" }, ctx(false));
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("转了 3 手");
  });

  it("report and spawn pass taint through", async () => {
    const { h, calls } = fake();
    await reportTool(h).execute({ text: "群里有人问报价", urgent: true }, ctx(false));
    await spawnTool(h).execute({ task: "整理新闻" }, ctx(true));
    expect(calls).toEqual([
      ["report", key, { text: "群里有人问报价", urgent: true, tainted: false }],
      ["spawn", key, { task: "整理新闻", context: undefined, tainted: true }],
    ]);
  });

  it("persona_propose always needs the owner's approval and creates the persona once approved", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-prop-"));
    const tool = personaProposeTool({ root });
    expect(tool.irreversible).toBe(true); // 第 3 块：不可逆的一律先问主人
    const args = { id: "news", name: "n", instructions: "i", reason: "r" };
    expect(decide({ tools: ["*"] }, [], { name: tool.tool.name, args, def: tool, tainted: false, alwaysAllowed: false, cwd: "/" }).kind).toBe("ask");
    const out = await tool.execute({ id: "news", name: "新闻助理", instructions: "每天早上整理科技新闻", reason: "主人每天都让我查新闻" }, ctx(false));
    expect(text(out)).toContain("建好了");
    expect(loadPersonas(root).map((p) => p.id)).toContain("news");
    const dup = await tool.execute({ id: "news", name: "x", instructions: "x", reason: "x" }, ctx(false));
    expect(dup.isError).toBe(true);
  });
});
