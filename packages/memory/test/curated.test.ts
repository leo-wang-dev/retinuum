import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { memoryDirectory } from "../src/index.ts";

const dm: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const group: ThreadKey = { persona: "main", thread: "family", trust: { kind: "group", id: "family" } };
const visitor: ThreadKey = { persona: "main", thread: "v1", trust: { kind: "visitor", id: "x" } };

async function seeded() {
  const root = await mkdtemp(join(tmpdir(), "rt-cur-"));
  await mkdir(join(root, "main"), { recursive: true });
  await writeFile(join(root, "shared.md"), "主人叫 Leo，在上海\n");
  await writeFile(join(root, "main", "facts.md"), "- 老婆对花生过敏\n- 2026-12-01 起不喝咖啡\n");
  return root;
}

describe("memoryDirectory", () => {
  it("owner threads see where the two memory files are and what's in them, as written (the model edits them with file tools)", async () => {
    const root = await seeded();
    const d = memoryDirectory({ root })(dm);
    expect(d).toContain(join(root, "shared.md"));
    expect(d).toContain(join(root, "main", "facts.md"));
    expect(d).toContain("主人叫 Leo，在上海");
    expect(d).toContain("- 老婆对花生过敏\n- 2026-12-01 起不喝咖啡");
  });

  it("with nothing written yet, owner threads still learn where the files are", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-cur-"));
    expect(memoryDirectory({ root })(dm)).toContain(join(root, "main", "facts.md"));
    expect(memoryDirectory({ root })(dm)).toContain("都还是空的");
  });

  it("groups and visitors see nothing", async () => {
    const root = await seeded();
    expect(memoryDirectory({ root })(group)).toBe("");
    expect(memoryDirectory({ root })(visitor)).toBe("");
  });

  it("when too long, keeps the shared file and the newest of the persona's own lines, and says where the rest is", async () => {
    const root = await seeded();
    const d = memoryDirectory({ root, maxLines: 2 })(dm);
    expect(d).toContain("主人叫 Leo，在上海"); // 共享层（姓名、时区）不先被挤掉
    expect(d).toContain("2026-12-01 起不喝咖啡");
    expect(d).not.toContain("老婆对花生过敏");
    expect(d).toMatch(/还有 1 行没列出/);
  });
});
