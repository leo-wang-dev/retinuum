import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { createPersona, householdFacts, loadPersonas, sendTool, type Household } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const text = (o: { content: { type: string; text?: string }[] }) => o.content.map((c) => c.text ?? "").join("");

describe("send tool", () => {
  it("passes the caller and the turn's taint; refusals come back as errors", async () => {
    const calls: unknown[][] = [];
    const ok = { async send(...a: unknown[]) { calls.push(a); } } as unknown as Household;
    await sendTool(ok).execute({ to: "travel", text: "查机票" }, { cwd: "/", signal: new AbortController().signal, key, tainted: true });
    expect(calls).toEqual([[key, "travel", "查机票", true, undefined]]);
    const bad = { async send() { throw new Error("没有分身 x"); } } as unknown as Household;
    const out = await sendTool(bad).execute({ to: "x", text: "y" }, { cwd: "/", signal: new AbortController().signal, key });
    expect(out.isError).toBe(true);
    expect(text(out)).toContain("没有分身 x");
  });
});

describe("householdFacts", () => {
  it("says who you are, where your instructions live, and who else there is — as of now", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-facts-"));
    const home = { personas: () => loadPersonas(root) } as unknown as Household;
    expect(householdFacts(home, root, "main")).toContain("（还没有）");
    expect(householdFacts(home, root, "main")).toContain("## 你的做法\n（还没写）"); // 说清是空的，免得模型再去读一遍
    createPersona(root, "travel", "负责查航班\n第二行");
    const m = householdFacts(home, root, "main");
    expect(m).toContain("主人日常和你说话");
    expect(m).toContain("- travel：负责查航班");
    expect(m).not.toContain("第二行");
    const t = householdFacts(home, root, "travel");
    expect(t).toContain(join(root, "travel", "AGENT.md"));
    expect(t).toContain("## 你的做法\n负责查航班\n第二行");
    expect(t).toContain("- main");
  });
});
