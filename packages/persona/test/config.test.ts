import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type { ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { configFile, guardPersonaConfig, readPersonaConfig, writePersonaConfig } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const write: ToolDefinition<{ path: string; content: string }> = {
  tool: { name: "write", description: "write", parameters: obj({ path: str(), content: str() }) },
  idempotent: false,
  async execute({ path, content }, ctx) {
    await writeFile(join(ctx.cwd, path), content);
    return { content: [{ type: "text", text: "ok" }] };
  },
};

describe("persona config", () => {
  it("no file = no limits of its own; the owner's settings round-trip; null clears one", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-pconf-"));
    expect(readPersonaConfig(root, "main")).toEqual({});
    writePersonaConfig(root, "main", { tools: ["group:fs", "web_fetch"], dailyUsd: 0.5 });
    expect(readPersonaConfig(root, "main")).toEqual({ tools: ["group:fs", "web_fetch"], dailyUsd: 0.5 });
    writePersonaConfig(root, "main", { tools: undefined, dailyUsd: 0.5 }); // 没给（undefined）的不动
    expect(readPersonaConfig(root, "main").tools).toEqual(["group:fs", "web_fetch"]);
    writePersonaConfig(root, "main", { tools: null });
    expect(readPersonaConfig(root, "main")).toEqual({ dailyUsd: 0.5 });
  });

  it("rejects junk: odd tool names, negative or non-numeric budgets", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-pconf-"));
    expect(() => writePersonaConfig(root, "main", { tools: ["bash; rm -rf /"] })).toThrow("工具");
    expect(() => writePersonaConfig(root, "main", { tools: "bash" as never })).toThrow("工具");
    expect(() => writePersonaConfig(root, "main", { dailyUsd: -1 })).toThrow("预算");
    expect(() => writePersonaConfig(root, "main", { dailyUsd: "1" as never })).toThrow("预算");
  });

  it("a broken file fails closed: no tools (the budget falls back to the household's)", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-pconf-"));
    await mkdir(join(root, "main"), { recursive: true });
    await writeFile(configFile(root, "main"), "{ not json");
    expect(readPersonaConfig(root, "main")).toEqual({ tools: [] });
    await writeFile(configFile(root, "main"), JSON.stringify({ tools: [1, 2] }));
    expect(readPersonaConfig(root, "main")).toEqual({ tools: [] });
  });

  it("write/edit cannot touch any persona's config.json: relative, ../, other case, via a symlinked dir", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-pconf-"));
    writePersonaConfig(root, "main", { dailyUsd: 1 });
    await mkdir(join(root, "travel"), { recursive: true });
    const outside = await mkdtemp(join(tmpdir(), "rt-pconf-out-"));
    await symlink(join(root, "main"), join(outside, "alias")); // 工作目录外面一个指进分身目录的链接
    const [w] = guardPersonaConfig([write] as ToolDefinition[], root);
    const ctx = { cwd: join(root, "travel"), signal: new AbortController().signal, key: { ...key, persona: "travel" } };
    for (const path of [configFile(root, "main"), "../main/config.json", "../main/CONFIG.JSON", join(outside, "alias", "config.json"), "config.json"]) {
      const out = await w!.execute({ path, content: '{"dailyUsd":999}' }, ctx);
      expect(out.isError, path).toBe(true);
      expect(JSON.stringify(out.content)).toContain("主人");
    }
    expect(JSON.parse(await readFile(configFile(root, "main"), "utf8"))).toEqual({ dailyUsd: 1 });
    // 别的文件照常
    expect((await w!.execute({ path: "notes.md", content: "x" }, ctx)).isError).toBeFalsy();
  });
  it("a persona with limits of its own can't write under the personas root outside its own dir (can't mint an unlimited persona)", async () => {
    const root = await mkdtemp(join(tmpdir(), "rt-pconf-"));
    await mkdir(join(root, "main"), { recursive: true });
    writePersonaConfig(root, "travel", { tools: ["group:fs"] });
    const [w] = guardPersonaConfig([write] as ToolDefinition[], root);
    const as = (persona: string) => ({ cwd: join(root, persona), signal: new AbortController().signal, key: { ...key, persona } });
    for (const path of ["../helper/AGENT.md", join(root, "main", "AGENT.md"), "../x.md", "../Travel2/AGENT.md"]) {
      const out = await w!.execute({ path, content: "什么都能做" }, as("travel"));
      expect(out.isError, path).toBe(true);
      expect(JSON.stringify(out.content)).toContain("自己的目录");
    }
    expect((await w!.execute({ path: "AGENT.md", content: "改自己的做法" }, as("travel"))).isError).toBeFalsy();
    // 没有自己限制的分身（main）照样能建分身
    await mkdir(join(root, "helper"), { recursive: true });
    expect((await w!.execute({ path: "../helper/AGENT.md", content: "帮手" }, as("main"))).isError).toBeFalsy();
  });
});
