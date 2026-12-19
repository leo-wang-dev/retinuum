import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import type { LlmClient, ThreadKey } from "@retinuum/core";
import type { ToolDefinition } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { fileVault, openClients, serveGateway, startHome, type HomeEvent } from "../src/index.ts";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const fakeKey = () => `sk-${Array.from(randomBytes(40), (b) => ALNUM[b % 62]).join("")}`;
const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as Record<string, string>, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
const llmOf = (brain: (ctx: Context) => string | AssistantMessage): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx) {
    const r = brain(ctx);
    return typeof r === "string" ? fauxAssistantMessage(r) : r;
  },
});
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};
const fetchTool: ToolDefinition = {
  tool: { name: "fetch", description: "f", parameters: obj({}) },
  idempotent: true,
  external: true,
  async execute() {
    return { content: [{ type: "text", text: "网页内容" }] };
  },
};
/** 数据目录里所有文件（含 sqlite 索引）的内容拼起来：找有没有落盘的真值。 */
const everything = (dir: string): string =>
  readdirSync(dir)
    .map((f) => join(dir, f))
    .map((p) => (statSync(p).isDirectory() ? everything(p) : readFileSync(p).toString("latin1") + readFileSync(p).toString("utf8")))
    .join("\n");
const ends = (seen: HomeEvent[], thread = "owner-dm") => seen.filter((e) => e.type === "event" && e.key.thread === thread && e.event.type === "turn/end").length;
const lastUser = (ctx: Context) => JSON.stringify(ctx.messages.at(-1)?.content ?? "");

async function boot(brain: (ctx: Context) => string | AssistantMessage) {
  const data = await mkdtemp(join(tmpdir(), "rt-vh-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", vault: fileVault(data), tools: (b) => [...b.filter((t) => !t.tool.name.startsWith("web_")), fetchTool], inbox: { debounceMs: 0 } });
  const seen: HomeEvent[] = [];
  home.subscribe((e) => seen.push(e));
  return { home, data, seen };
}

describe("vault in the home", () => {
  it("a key the owner pastes never reaches the model or the disk in clear; the persona uses it by ref and its output comes back scrubbed", async () => {
    const key = fakeKey();
    const prompts: string[] = [];
    let ref = "";
    const { home, data, seen } = await boot((ctx) => {
      prompts.push(JSON.stringify(ctx));
      if (ctx.messages.at(-1)?.role === "toolResult") return "查好了";
      ref = /\{\{vault:[\w.-]+\}\}/.exec(lastUser(ctx))?.[0] ?? "";
      return call("bash", { command: 'echo "len=${#T} val=$T"', env: { T: ref } });
    });
    await home.send(home.ownerDm("main"), `这是我的 key：${key} 帮我查一下`);
    await until(() => ends(seen) === 1);
    expect(ref).toMatch(/^\{\{vault:pasted-/);
    const result = seen.flatMap((e) => (e.type === "event" && e.event.type === "tool/result" ? [JSON.stringify(e.event.content)] : []))[0]!;
    expect(result).toContain(`len=${key.length} val=${ref}`); // 命令拿到的是真值（长度对），输出里换回了引用
    expect(prompts.join("\n")).not.toContain(key);
    expect(prompts.join("\n")).toContain("## 密钥仓库");
    await home.stop();
    expect(everything(data)).not.toContain(key);
  });

  it("in a turn that read outside content, using a ref waits for the owner's approval", async () => {
    let step = 0;
    const { home } = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("fetch", {});
      return ++step === 1 ? call("bash", { command: "echo hi", env: { T: "{{vault:gh}}" } }) : "好";
    });
    home.vault!.set("gh", { value: "gh-secret-value" });
    await home.send(home.ownerDm("main"), "看个网页，然后调接口");
    await until(() => home.pending().length === 1);
    const a = home.pending()[0]!;
    expect(a).toMatchObject({ name: "bash", args: { env: { T: "{{vault:gh}}" } } }); // 卡片上是引用，不是值
    home.answer(a.key, a.seq, "deny");
    await home.stop();
  });

  it("someone else's key-like text in a group is hidden before it is logged, and not stored", async () => {
    const key = fakeKey();
    const { home, data, seen } = await boot(() => "收到");
    const group: ThreadKey = { persona: "main", thread: "fam", trust: { kind: "group", id: "fam" } };
    await home.send(group, `群友：${key}`, { source: "channel", external: true });
    await until(() => ends(seen, "fam") === 1);
    expect(home.vault!.list()).toEqual([]);
    await home.stop();
    expect(everything(data)).not.toContain(key);
  });

  it("over the gateway: owner-only set / list / delete; values never come back; delete fires the owner's revoke request", async () => {
    const hits: { method?: string; auth?: string; body: string }[] = [];
    const srv = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      hits.push({ method: req.method, auth: req.headers.authorization, body });
      res.end(JSON.stringify({ echoed: req.headers.authorization }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const revokeUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/revoke`;
    const { home, data } = await boot(() => "好");
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients });
    const raw: string[] = [];
    const open = async (token: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${gw.port}`);
      await new Promise((r) => ws.addEventListener("open", r));
      const replies = new Map<number, { ok: boolean; value?: unknown; error?: string }>();
      ws.addEventListener("message", (m) => {
        raw.push(String(m.data));
        const x = JSON.parse(String(m.data));
        if (x.type === "reply") replies.set(x.id, x);
      });
      ws.send(JSON.stringify({ type: "hello", token }));
      let id = 0;
      return {
        ws,
        call: async (msg: Record<string, unknown>) => {
          const n = ++id;
          ws.send(JSON.stringify({ id: n, ...msg }));
          await until(() => replies.has(n));
          return replies.get(n)!;
        },
      };
    };
    const secret = fakeKey();
    const owner = await open("owner-token");
    expect(await owner.call({ type: "vault-set", name: "svc", value: secret, revoke: { url: revokeUrl, method: "DELETE", headers: { authorization: "Bearer {{vault:svc}}" } } })).toMatchObject({ ok: true, value: { name: "svc" } });
    expect(await owner.call({ type: "vault-set", name: "bad name", value: secret })).toMatchObject({ ok: false });
    const list = await owner.call({ type: "vault-list" });
    expect(list).toMatchObject({ ok: true, value: { backend: "file", items: [{ name: "svc", revocable: true }] } });
    const adapter = await open(clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" }));
    expect(await adapter.call({ type: "vault-list" })).toMatchObject({ ok: false });
    expect(await adapter.call({ type: "vault-set", name: "x", value: "y" })).toMatchObject({ ok: false });
    const del = await owner.call({ type: "vault-delete", name: "svc" });
    expect(del).toMatchObject({ ok: true, value: { deleted: true, revoke: expect.stringContaining("200") } });
    expect(hits).toEqual([{ method: "DELETE", auth: `Bearer ${secret}`, body: "" }]);
    expect(raw.join("\n")).not.toContain(secret); // 录入、列表、删除（对方回显了密钥）的回复里都没有值
    owner.ws.close();
    adapter.ws.close();
    srv.close();
    await gw.close();
    await home.stop();
  });
});
