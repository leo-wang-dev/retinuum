import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type { ThreadKey } from "@retinuum/core";
import { decide, type ToolDefinition } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { guardSkills } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
/** 和 tools-basic 的 write 一样：整体覆盖。 */
const write: ToolDefinition<{ path: string; content: string }> = {
  tool: { name: "write", description: "write", parameters: obj({ path: str(), content: str() }) },
  idempotent: false,
  async execute({ path, content }) {
    if (content === "FAIL") return { content: [{ type: "text", text: "写失败" }], isError: true };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return { content: [{ type: "text", text: "ok" }] };
  },
};
const read: ToolDefinition<{ path: string }> = { ...write, tool: { ...write.tool, name: "read" } } as never;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "rt-guard-"));
  const [w, r] = guardSkills([write, read] as ToolDefinition[], root);
  const file = join(root, "main", "skills", "ledger", "SKILL.md");
  const ctx = { cwd: root, signal: new AbortController().signal, key };
  const run = (content: string, path = file) => w!.execute({ path, content }, ctx);
  const ask = (path = file) => decide({ tools: ["*"] }, { name: "write", args: { path, content: "x" }, def: w!, tainted: false, alwaysAllowed: true, cwd: root });
  return { root, file, w: w!, r: r!, run, ask };
}

describe("guardSkills", () => {
  it("the persona creates and rewrites its own skills freely", async () => {
    const { file, run, ask } = await setup();
    expect(ask().kind).toBe("allow"); // 新技能
    await run("v1");
    expect(ask().kind).toBe("allow"); // 自己上次写的，没人动过
    await run("v2");
    expect(await readFile(file, "utf8")).toBe("v2");
  });

  it("after the owner edits SKILL.md by hand, the next model write asks the owner (even if always-allowed); once approved and written, back to free", async () => {
    const { file, run, ask } = await setup();
    await run("分身写的 v1");
    await writeFile(file, "主人手改的 v2");
    expect(ask()).toMatchObject({ kind: "ask", reason: expect.stringContaining("主人") });
    expect(ask().kind === "ask" && ask()).toMatchObject({ reason: expect.stringContaining(file) });
    await run("主人批准后分身写的 v3"); // 批准后执行
    expect(ask().kind).toBe("allow");
  });

  it("a SKILL.md the harness never wrote (the owner made it) asks before the first model write", async () => {
    const { file, ask } = await setup();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "主人自己写的技能");
    expect(ask().kind).toBe("ask");
    expect(ask(join(dirname(file), "../ledger/SKILL.md")).kind).toBe("ask"); // 绕一下的路径也认
    expect(ask("main/skills/ledger/SKILL.md").kind).toBe("ask"); // 相对路径按工作目录解析
  });

  it("aliased paths to the same SKILL.md still ask: symlinked dir, /private on macOS, other letter case on case-insensitive disks", async () => {
    const { root, file, ask } = await setup();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "主人自己写的技能");
    const alias = `${root}-alias`;
    await symlink(root, alias);
    expect(ask(join(alias, "main", "skills", "ledger", "SKILL.md")).kind).toBe("ask");
    if (process.platform === "darwin") {
      if (root.startsWith("/var/")) expect(ask(`/private${file}`).kind).toBe("ask");
      expect(ask(join(root, "main", "skills", "ledger", "skill.md")).kind).toBe("ask");
      expect(ask(join(root, "main", "Skills", "ledger", "SKILL.MD")).kind).toBe("ask");
    }
  });

  it("the hash sidecar itself can't be written by the model without asking", async () => {
    const { file, run, ask } = await setup();
    await run("v1");
    expect(ask(join(dirname(file), ".harness-written")).kind).toBe("ask");
    expect(ask(join(dirname(file), "../../skills/new/.harness-written")).kind).toBe("ask");
  });

  it("a failed write doesn't count as the harness's version", async () => {
    const { file, run, ask } = await setup();
    await run("v1");
    await writeFile(file, "主人改的");
    await run("FAIL");
    expect(ask().kind).toBe("ask");
  });

  it("other files and other tools are untouched", async () => {
    const { root, r, ask } = await setup();
    const notes = join(root, "main", "skills", "ledger", "notes.md");
    await mkdir(dirname(notes), { recursive: true });
    await writeFile(notes, "主人写的附件");
    expect(ask(notes).kind).toBe("allow");
    expect(ask(join(root, "main", "AGENT.md")).kind).toBe("allow");
    expect(r.ask).toBeUndefined();
  });
});
