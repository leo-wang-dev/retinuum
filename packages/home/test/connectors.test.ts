import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { CONNECTORS, connectGateway, openClients, serveGateway, startHome } from "../src/index.ts";

const root = join(import.meta.dirname, "../../..");
const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond()) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(await cond()).toBe(true);
};

describe("connectors", () => {
  it("the catalog matches the connectors: every env var name is read by that app, the name is the channel's name, the command exists", () => {
    const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts as Record<string, string>;
    for (const c of CONNECTORS) {
      const main = readFileSync(join(root, "apps", c.name, "src", "main.ts"), "utf8");
      for (const v of [...c.required, ...c.optional]) expect(main, `${c.name} ${v}`).toContain(v);
      expect(readFileSync(join(root, "packages", `channel-${c.name}`, "src", "connector.ts"), "utf8")).toContain(`name: "${c.name}"`);
      expect(scripts[c.name], c.name).toBeDefined();
    }
  });

  it("the gateway lists connected clients (owner only); a channel's self-report and its last error show up, and it is gone when it disconnects", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-conn-"));
    const home = await startHome({ data, llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1e3, call: async () => fauxAssistantMessage("好") }, ownerId: "leo", inbox: { debounceMs: 0 } });
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients });
    const url = `ws://127.0.0.1:${gw.port}`;
    const feishu = await connectGateway(url, "owner-token");
    feishu.channelStatus!({ channel: "feishu", push: true, owner: true });
    const consoleToken = clients.add("phone", "owner");
    const phone = await connectGateway(url, consoleToken);
    type Row = { name: string; role: string; since: string; channel?: { channel: string; push: boolean; owner: boolean; error?: string } };
    const list = async () => (await rawCall(url, consoleToken, { type: "clients" })) as Row[];
    await until(async () => (await list()).some((r) => r.channel?.channel === "feishu"));
    const rows = await list();
    expect(rows.find((r) => r.channel)).toMatchObject({ name: "owner", role: "owner", since: expect.any(String), channel: { channel: "feishu", push: true, owner: true } });
    expect(rows.some((r) => r.name === "phone")).toBe(true);
    feishu.channelStatus!({ channel: "feishu", push: true, owner: true, error: "发送出错：429" });
    await until(async () => (await list()).some((r) => r.channel?.error === "发送出错：429"));
    await feishu.stop();
    await until(async () => !(await list()).some((r) => r.channel));
    const catalog = (await rawCall(url, consoleToken, { type: "connectors" })) as { name: string }[];
    expect(catalog.map((c) => c.name)).toContain("feishu");
    const mcp = clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    await expect(rawCall(url, mcp, { type: "clients" })).rejects.toThrow();
    await expect(rawCall(url, mcp, { type: "channel-status", channel: "x", push: false, owner: false })).rejects.toThrow();
    await phone.stop();
    await gw.close();
    await home.stop();
  });
});

/** 直接发一条协议消息拿回复（控制台就是这样用的）。 */
async function rawCall(url: string, token: string, msg: Record<string, unknown>): Promise<unknown> {
  const ws = new WebSocket(url);
  try {
    return await new Promise((ok, fail) => {
      ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "hello", token })));
      ws.addEventListener("message", (m) => {
        const x = JSON.parse(String(m.data));
        if (x.type === "ready") ws.send(JSON.stringify({ id: 1, ...msg }));
        if (x.type === "reply") (x.ok ? ok(x.value) : fail(new Error(x.error)));
      });
      ws.addEventListener("close", () => fail(new Error("closed")));
    });
  } finally {
    ws.close();
  }
}
