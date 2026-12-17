import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { skillsDirectory } from "../src/index.ts";

const dm = (persona: string): ThreadKey => ({ persona, thread: "owner-dm", trust: { kind: "owner", id: "leo" } });
const skill = async (root: string, persona: string, name: string, body: string) => {
  await mkdir(join(root, persona, "skills", name), { recursive: true });
  await writeFile(join(root, persona, "skills", name, "SKILL.md"), body);
};

describe("skillsDirectory", () => {
  it("says where skills go when there are none yet", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-skills-"));
    const out = skillsDirectory({ root })(dm("main"));
    expect(out).toContain("## 你的技能");
    expect(out).toContain("（还没有）");
    expect(out).toContain(join(root, "main", "skills", "<名字>", "SKILL.md"));
  });

  it("lists each skill with its one-line description, frontmatter or first line", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-skills-"));
    await skill(root, "main", "weekly-report", "---\nname: weekly-report\ndescription: 周五写周报时用\n---\n步骤……");
    await skill(root, "main", "visa", "# 办签证时用：先查使馆\n\n细节……");
    const out = skillsDirectory({ root })(dm("main"));
    expect(out).toContain("- weekly-report：周五写周报时用");
    expect(out).toContain("- visa：办签证时用：先查使馆");
    expect(out).not.toContain("步骤");
    expect(out).not.toContain("细节");
  });

  it("each persona sees only its own skills", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-skills-"));
    await skill(root, "travel", "visa", "办签证时用");
    expect(skillsDirectory({ root })(dm("travel"))).toContain("- visa");
    expect(skillsDirectory({ root })(dm("main"))).not.toContain("visa");
  });

  it("lists at most max and says how many are left out", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-skills-"));
    for (const n of ["a", "b", "c"]) await skill(root, "main", n, `${n} 时用`);
    const out = skillsDirectory({ root, max: 2 })(dm("main"));
    expect(out.match(/^- /gm)).toHaveLength(2);
    expect(out).toContain("还有 1 个");
  });

  it("is empty for threads that are not the owner's (they can't read the files anyway)", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-skills-"));
    await skill(root, "main", "visa", "办签证时用");
    expect(skillsDirectory({ root })({ persona: "main", thread: "family", trust: { kind: "group", id: "family" } })).toBe("");
  });
});
