import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeMem, startClaudeMem } from "../src/index.ts";

const bun = join(homedir(), ".bun/bin/bun");

describe.skipIf(!existsSync(bun))("startClaudeMem (real worker)", () => {
  it("starts an isolated worker with the personal-assistant mode, answers search, and stops", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "rt-cmw-"));
    const port = 38000 + Math.floor(Math.random() * 1000);
    const w = await startClaudeMem({ dataDir, port, bun, llm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", model: "none" } });
    try {
      const health = await (await fetch(`${w.baseUrl}/api/health`)).json();
      expect(health).toMatchObject({ status: "ok", ai: { provider: "openai-compatible" } });
      expect(existsSync(join(dataDir, "claude-mem.db"))).toBe(true); // 数据在我们给的目录，不在 ~/.claude-mem
      expect(await createClaudeMem({ baseUrl: w.baseUrl }).search("main", "周岚", 5)).toEqual([]);
    } finally {
      await w.stop();
    }
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  }, 60_000);

  const llm = { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", model: "none" };

  it("refuses to adopt a worker it did not start (port already taken)", async () => {
    const port = 38000 + Math.floor(Math.random() * 1000);
    const a = await startClaudeMem({ dataDir: await mkdtemp(join(tmpdir(), "rt-cmw-")), port, bun, llm });
    try {
      await expect(startClaudeMem({ dataDir: await mkdtemp(join(tmpdir(), "rt-cmw-")), port, bun, llm })).rejects.toThrow(/端口|启动失败/);
      expect((await fetch(`${a.baseUrl}/api/health`)).ok).toBe(true); // 别人的 worker 没被动
    } finally {
      await a.stop();
    }
  }, 90_000);

  it("the worker dies with the parent process even without stop()", async () => {
    const port = 38000 + Math.floor(Math.random() * 1000);
    const dir = await mkdtemp(join(tmpdir(), "rt-cmw-"));
    const script = join(dir, "parent.mts");
    await writeFile(
      script,
      `import { startClaudeMem } from ${JSON.stringify(join(import.meta.dirname, "../src/index.ts"))};\n` +
        `await startClaudeMem({ dataDir: ${JSON.stringify(join(dir, "data"))}, port: ${port}, bun: ${JSON.stringify(bun)}, llm: ${JSON.stringify(llm)} });\n` +
        `process.exit(0);\n`,
    );
    execFileSync(join(import.meta.dirname, "../../../node_modules/.bin/tsx"), [script], { cwd: join(import.meta.dirname, "..") });
    await new Promise((r) => setTimeout(r, 1500));
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  }, 90_000);
});
