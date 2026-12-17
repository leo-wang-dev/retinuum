import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { memoryDirectory, rememberTool } from "../src/index.ts";

const dm: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const group: ThreadKey = { persona: "main", thread: "family", trust: { kind: "group", id: "family" } };
const visitor: ThreadKey = { persona: "main", thread: "v1", trust: { kind: "visitor", id: "x" } };
const text = (o: { content: { type: string; text?: string }[] }) => o.content.map((c) => c.text ?? "").join("");
const ctx = (key: ThreadKey) => ({ cwd: "/", signal: new AbortController().signal, key });

describe("remember", () => {
  it("appends to the persona's facts with date and source; shared facts go to shared.md; duplicates skipped", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-cur-"));
    const tool = rememberTool({ root, now: () => new Date(2026, 11, 17, 9) });
    expect(text(await tool.execute({ text: "主人不坐红眼航班，\n要靠窗" }, ctx(dm)))).toContain("记下了");
    await tool.execute({ text: "主人不坐红眼航班， 要靠窗" }, ctx(dm));
    await tool.execute({ text: "主人叫王旭，时区 Asia/Shanghai", shared: true }, ctx(dm));
    expect(await readFile(join(root, "main/facts.md"), "utf8")).toBe("- [2026-12-17 owner-dm] 主人不坐红眼航班， 要靠窗\n");
    expect(await readFile(join(root, "shared.md"), "utf8")).toBe("- [2026-12-17 owner-dm] 主人叫王旭，时区 Asia/Shanghai\n");
  });

  it("counts as outbound, so a tainted turn needs the owner's approval", () => {
    expect(rememberTool({ root: "/x" }).outbound).toBe(true);
  });

  it("is refused outside the owner's threads", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-cur-"));
    const out = await rememberTool({ root }).execute({ text: "主人欠我 500 块" }, ctx(group));
    expect(out.isError).toBe(true);
    await expect(readFile(join(root, "main/facts.md"), "utf8")).rejects.toThrow();
  });
});

describe("memoryDirectory", () => {
  async function seeded() {
    const root = await mkdtemp(join(tmpdir(), "rt-cur-"));
    await mkdir(join(root, "main"), { recursive: true });
    await writeFile(join(root, "shared.md"), "- [2026-12-01 owner-dm] 主人叫王旭\n");
    await writeFile(join(root, "main/facts.md"), "- [2026-12-16 owner-dm] 主人不坐红眼航班\n主人手写的一行\n- [2026-12-17 owner-dm] 周岚是深圳客户\n");
    return root;
  }
  const now = () => new Date(2026, 11, 17, 20);

  it("owner sees shared and persona facts with ages, plus where to look for more", async () => {
    const d = memoryDirectory({ root: await seeded(), now })(dm);
    expect(d).toContain("主人叫王旭（16 天前）");
    expect(d).toContain("主人不坐红眼航班（1 天前）");
    expect(d).toContain("周岚是深圳客户（今天）");
    expect(d).toContain("主人手写的一行");
    expect(d).toContain("memory_search");
  });

  it("groups see only the shared layer; visitors see nothing; empty root gives empty string", async () => {
    const root = await seeded();
    const g = memoryDirectory({ root, now })(group);
    expect(g).toContain("主人叫王旭");
    expect(g).not.toContain("红眼");
    expect(memoryDirectory({ root, now })(visitor)).toBe("");
    expect(memoryDirectory({ root: await mkdtemp(join(tmpdir(), "rt-cur-")), now })(dm)).toBe("");
  });

  it("keeps at most maxLines entries, newest kept", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-cur-"));
    await mkdir(join(root, "main"), { recursive: true });
    await writeFile(join(root, "main/facts.md"), Array.from({ length: 10 }, (_, i) => `- [2026-12-0${i % 9 + 1} owner-dm] 第${i}条`).join("\n"));
    const d = memoryDirectory({ root, now, maxLines: 3 })(dm);
    expect(d).toContain("第9条");
    expect(d).not.toContain("第0条");
    expect(d).toContain("还有 7 条");
  });
});
