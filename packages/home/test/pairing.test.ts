import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { connectGateway, createPairing, openClients, pairRoute, redeemPairing, serveGateway, startHome } from "../src/index.ts";

describe("device pairing", () => {
  it("a one-time code becomes the device's own owner token; the code works once, expires after 10 minutes, and the device can be revoked alone", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-pair-"));
    const clients = openClients(data, "owner-token");
    const code = createPairing(data, "iphone");
    expect(redeemPairing(data, clients, "wrong")).toBeUndefined();
    const r = redeemPairing(data, clients, code)!;
    expect(r.name).toBe("iphone");
    expect(clients.check(r.token)).toMatchObject({ name: "iphone", role: "owner" });
    expect(redeemPairing(data, clients, code)).toBeUndefined(); // 只能用一次
    const old = createPairing(data, "ipad", Date.now() - 11 * 60_000);
    expect(redeemPairing(data, clients, old)).toBeUndefined(); // 过期
    clients.revoke("iphone");
    expect(clients.check(r.token)).toBeUndefined();
  });

  it("names are not silently taken over: add refuses an existing name unless replace; pairing refuses a name another role uses; revoking a device also revokes its -node token", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-pair-"));
    const clients = openClients(data, "owner-token");
    const mcp = clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    expect(() => clients.add("mcp", "owner")).toThrow("已经有");
    expect(clients.check(mcp)).toMatchObject({ name: "mcp", role: "adapter" });
    // 配对：别的角色在用的名字不行（生成时就拒；生成后才被占的，兑换时拒）
    expect(() => createPairing(data, "mcp")).toThrow("mcp");
    const code = createPairing(data, "phone");
    clients.add("phone", "node");
    expect(() => redeemPairing(data, clients, code)).toThrow("phone");
    expect(clients.list().find((c) => c.name === "phone")?.role).toBe("node");
    // 同一台设备重新配对：换掉它原来的 owner 令牌
    const first = redeemPairing(data, clients, createPairing(data, "iphone"))!;
    const second = redeemPairing(data, clients, createPairing(data, "iphone"))!;
    expect(clients.check(first.token)).toBeUndefined();
    expect(clients.check(second.token)).toMatchObject({ name: "iphone", role: "owner" });
    // 吊销设备的 owner 令牌，连带它的 -node 令牌
    const node = clients.add("iphone-node", "node");
    expect(clients.add("iphone-node", "node", undefined, { replace: true })).not.toBe(node);
    clients.revoke("iphone");
    expect(clients.list().map((c) => c.name).sort()).toEqual(["mcp", "phone"]);
  });

  it("POST /pair over the gateway: the token connects as owner; bad codes count toward the 429 limit", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-pair-"));
    const home = await startHome({ data, ownerId: "leo", llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("好") } });
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients, routes: [pairRoute(data, clients)] });
    const base = `http://127.0.0.1:${gw.port}`;
    const code = createPairing(data, "laptop");
    const res = await fetch(`${base}/pair`, { method: "POST", body: JSON.stringify({ code }) });
    const { token } = (await res.json()) as { token: string };
    const c = await connectGateway(`ws://127.0.0.1:${gw.port}`, token);
    expect(c.dataDir).toBe(data); // owner 才拿得到
    await c.stop();
    for (let i = 0; i < 20; i++) expect((await fetch(`${base}/pair`, { method: "POST", body: JSON.stringify({ code: `x${i}` }) })).status).toBe(401);
    expect((await fetch(`${base}/pair`, { method: "POST", body: JSON.stringify({ code: "x-more" }) })).status).toBe(429);
    // 对的码照样能用（码是 144 位随机数，猜不中；限流只为挡噪音，不能让人借它把主人锁在外面）
    expect((await fetch(`${base}/pair`, { method: "POST", body: JSON.stringify({ code: createPairing(data, "late") }) })).status).toBe(200);
    await gw.close();
    await home.stop();
  });
});

describe("pair-device over the gateway", () => {
  it("only the owner can mint a pairing code, and the code works once", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-pair-"));
    const home = await startHome({ data, ownerId: "leo", llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("好") } });
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients, routes: [pairRoute(data, clients)] });
    const url = `ws://127.0.0.1:${gw.port}`;
    const ask = (token: string, msg: object) =>
      new Promise<any>((ok) => {
        const ws = new WebSocket(url);
        ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token }));
        ws.onmessage = (m) => {
          const x = JSON.parse(String(m.data));
          if (x.type === "ready") ws.send(JSON.stringify({ id: 1, ...msg }));
          if (x.type === "reply") (ws.close(), ok(x));
        };
      });
    const r = await ask("owner-token", { type: "pair-device", name: "ipad" });
    expect(r.ok).toBe(true);
    const base = `http://127.0.0.1:${gw.port}`;
    expect((await fetch(`${base}/pair`, { method: "POST", body: JSON.stringify({ code: r.value.code }) })).status).toBe(200);
    expect((await fetch(`${base}/pair`, { method: "POST", body: JSON.stringify({ code: r.value.code }) })).status).toBe(401);
    const adapter = clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
    expect((await ask(adapter, { type: "pair-device", name: "evil" })).ok).toBe(false);
    await gw.close();
    await home.stop();
  });
});

describe("devices and revoke over the gateway", () => {
  it("the owner lists tokens without hashes and revokes one; its live connection is dropped", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-revoke-"));
    const home = await startHome({ data, ownerId: "leo", llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("好") } });
    const clients = openClients(data, "owner-token");
    const phone = clients.add("iphone", "owner");
    const gw = await serveGateway(home, { token: "owner-token", clients });
    const url = `ws://127.0.0.1:${gw.port}`;
    const open = (token: string) =>
      new Promise<{ ws: WebSocket; closed: Promise<number>; ask: (msg: object) => Promise<any> }>((ok) => {
        const ws = new WebSocket(url);
        let n = 0;
        const waiting = new Map<number, (x: any) => void>();
        const closed = new Promise<number>((c) => (ws.onclose = (e) => c(e.code)));
        ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token }));
        ws.onmessage = (m) => {
          const x = JSON.parse(String(m.data));
          if (x.type === "ready") ok({ ws, closed, ask: (msg) => new Promise((r) => (waiting.set(++n, r), ws.send(JSON.stringify({ id: n, ...msg })))) });
          if (x.type === "reply") waiting.get(x.id)?.(x);
        };
      });
    const me = await open("owner-token");
    const it = await open(phone);
    const list = (await me.ask({ type: "devices" })).value;
    expect(list.map((d: any) => d.name)).toContain("iphone");
    expect(JSON.stringify(list)).not.toContain("hash");
    expect((await it.ask({ type: "devices" })).ok).toBe(true); // 设备也是主人
    expect((await me.ask({ type: "revoke", name: "iphone" })).value).toEqual({ revoked: true });
    expect(await it.closed).toBe(4003);
    expect((await me.ask({ type: "devices" })).value.map((d: any) => d.name)).not.toContain("iphone");
    expect((await me.ask({ type: "revoke", name: "nobody" })).value).toEqual({ revoked: false });
    const adapter = await open(clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" }));
    expect((await adapter.ask({ type: "devices" })).ok).toBe(false);
    expect((await adapter.ask({ type: "revoke", name: "mcp" })).ok).toBe(false);
    adapter.ws.close();
    me.ws.close();
    await gw.close();
    await home.stop();
  });
});
