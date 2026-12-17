import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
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
});
