import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { bashTool } from "@retinuum/tools-basic";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, parseVault } from "../src/index.ts";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";

const owner: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const group: ThreadKey = { persona: "main", thread: "family", trust: { kind: "group", id: "family" } };
const text = (o: { content: { type: string; text?: string }[] }) => o.content.map((c) => c.text ?? "").join("");
// 能不能连到外网（离线时跳过联网的两条）
const online = await fetch("https://example.com", { signal: AbortSignal.timeout(5000) }).then(() => true, () => false);

describe.skipIf(!SandboxManager.isSupportedPlatform())("sandbox (real)", () => {
  let box: Awaited<ReturnType<typeof createSandbox>>;
  let root: string;
  let bash: ReturnType<typeof bashTool>;
  const run = (command: string, key: ThreadKey) => bash.execute({ command }, { cwd: root, signal: new AbortController().signal, key });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "rt-box-"));
    await mkdir(join(root, "data"), { recursive: true });
    await writeFile(join(root, "data", "owner-dm.jsonl"), "主人的日志\n");
    process.env.RT_TEST_ECHO_TOKEN = "real-secret-123";
    process.env.RT_TEST_OTHER_SECRET = "should-not-leak";
    box = await createSandbox({ dataDir: join(root, "data"), workRoot: join(root, "work"), vault: [{ name: "RT_TEST_ECHO_TOKEN", hosts: ["postman-echo.com"] }] });
    bash = bashTool({ wrap: box.wrap });
  });
  afterAll(() => box?.stop());

  it("a command that does not touch the network runs as usual and is not external", async () => {
    const out = await run("echo 你好", owner);
    expect(text(out).trim()).toBe("你好");
    expect(out.external).toBeUndefined();
  });

  it.skipIf(!online)("an owner command that went online comes back as external content", async () => {
    const out = await run("curl -s -m 10 https://example.com | grep -o '<title>[^<]*'", owner);
    expect(text(out)).toContain("Example Domain");
    expect(out.external).toBe(true);
    expect(text(out)).toContain("EXTERNAL_CONTENT");
  });

  it("a group thread can't read the owner's data or home, works in its own directory", async () => {
    expect((await run(`cat ${join(root, "data", "owner-dm.jsonl")}`, group)).isError).toBe(true);
    expect((await run(`ls ${homedir()}`, group)).isError).toBe(true);
    const out = await run("pwd && echo ok > note.txt && cat note.txt", group);
    expect(out.isError).toBeFalsy();
    expect(text(out)).toContain(join(root, "work", "main", "family"));
    expect(text(out)).toContain("ok");
  });

  it.skipIf(!online)("a group thread can't go online", async () => {
    const out = await run("curl -s -m 10 -o /dev/null -w '%{http_code}' https://example.com", group);
    expect(text(out)).not.toContain("200");
    expect(out.external).toBeUndefined();
  });

  it("inside the sandbox a vault key is a stand-in, and other key-like env vars are withheld", async () => {
    const out = text(await run('echo "[$RT_TEST_ECHO_TOKEN] [$RT_TEST_OTHER_SECRET]"', owner));
    expect(out).not.toContain("real-secret-123");
    expect(out).not.toContain("should-not-leak");
    expect(out).toMatch(/\[\S+\] \[\]/); // 仓库里的有个替身，别的密钥是空的
  });

  it.skipIf(!online)("a vault key reaches its own host as the real value, and other hosts only see the stand-in", async () => {
    const mine = text(await run('curl -s -m 15 https://postman-echo.com/headers -H "X-T: $RT_TEST_ECHO_TOKEN"', owner));
    expect(mine).toContain("real-secret-123");
    const other = text(await run('curl -s -m 15 https://httpbin.org/headers -H "X-T: $RT_TEST_ECHO_TOKEN"', owner));
    expect(other).not.toContain("real-secret-123");
  });

  it("the owner can still read its own data", async () => {
    expect(text(await run(`cat ${join(root, "data", "owner-dm.jsonl")}`, owner))).toContain("主人的日志");
  });
});

describe("parseVault", () => {
  it("reads NAME=host,host;NAME=host", () => {
    expect(parseVault("GITHUB_TOKEN=api.github.com,uploads.github.com; TAVILY_API_KEY=api.tavily.com")).toEqual([
      { name: "GITHUB_TOKEN", hosts: ["api.github.com", "uploads.github.com"] },
      { name: "TAVILY_API_KEY", hosts: ["api.tavily.com"] },
    ]);
    expect(parseVault(undefined)).toEqual([]);
  });

  it("refuses an entry without hosts, so a key never goes everywhere by mistake", () => {
    expect(() => parseVault("GITHUB_TOKEN")).toThrow(/GITHUB_TOKEN/);
  });
});
