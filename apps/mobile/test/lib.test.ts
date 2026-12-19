import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createDevices, createPairing, openClients, pairRoute, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { connect, type GatewayState } from "../lib/gateway";
import { parsePairLink, redeem, wsUrl } from "../lib/link";
import { startNode } from "../lib/node";
import { line } from "../lib/protocol";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

describe("mobile lib", () => {
  it("parses pairing links (scanned or pasted) and nothing else", () => {
    expect(parsePairLink(" https://home.tail1.ts.net/pair#abcDEF_123-xyz ")).toEqual({ base: "https://home.tail1.ts.net", code: "abcDEF_123-xyz" });
    expect(parsePairLink("http://127.0.0.1:7421/pair#abcdefgh12")).toEqual({ base: "http://127.0.0.1:7421", code: "abcdefgh12" });
    expect(parsePairLink("https://h.example/retinuum/pair#abcdefgh12")).toEqual({ base: "https://h.example/retinuum", code: "abcdefgh12" });
    expect(parsePairLink("https://h.example/pair?code=abcdefgh12")).toBeUndefined();
    expect(parsePairLink("https://h.example/pair#short")).toBeUndefined();
    expect(parsePairLink("javascript:alert(1)//pair#abcdefgh12")).toBeUndefined();
    expect(wsUrl("https://h.example/")).toBe("wss://h.example/");
    expect(line({ seq: 3, type: "inbox/received", source: "owner", text: "hi" })).toEqual({ k: 3, who: "me", text: "hi" });
    expect(line({ seq: 4, type: "llm/response", message: { content: [{ type: "text", text: "好" }] } })).toEqual({ k: 4, who: "bot", text: "好" });
  });

  it("pairs, chats as owner, mints a node token, and serves only the enabled capabilities with a result size cap", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-mobile-"));
    const devices = createDevices();
    const home = await startHome({ data, devices, ownerId: "leo", inbox: { debounceMs: 0 }, tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("在呢") } });
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients, devices, routes: [pairRoute(data, clients)] });
    const base = `http://127.0.0.1:${gw.port}`;

    const link = parsePairLink(`${base}/pair#${createPairing(data, "iphone")}`)!;
    await expect(redeem(link.base, "wrong-code-123")).rejects.toThrow();
    const paired = await redeem(link.base, link.code);
    expect(paired.name).toBe("iphone");

    let st: GatewayState = { pending: [], online: false };
    const g = connect(wsUrl(base), paired.token, (s) => (st = s));
    await until(() => st.online);
    expect(st.mismatch).toBe(false);
    const turns: string[] = [];
    g.on((e) => e.type === "turn-done" && turns.push(e.turn.text));
    await g.call({ type: "send", key: { persona: "main", thread: "owner-dm", trust: st.ready!.owner }, text: "在吗" });
    await until(() => turns.includes("在呢"));

    const nt = (await g.call({ type: "node-token" })) as { name: string; token: string };
    expect(nt.name).toBe("iphone-node");
    const on = new Set(["clipboard.set", "big.thing"]);
    let clip = "";
    let nodeState = { online: false } as { online: boolean; error?: string };
    const node = startNode(
      wsUrl(base),
      nt.token,
      [
        { name: "clipboard.set", description: "放进剪贴板", params: { type: "object", properties: { text: { type: "string" } } }, run: async (a) => ((clip = String(a.text)), { ok: true }) },
        { name: "location.get", description: "位置", run: async () => ({ lat: 1 }) },
        { name: "big.thing", description: "太大", run: async () => ({ image: "A".repeat(1_100_000), mimeType: "image/jpeg" }) },
      ],
      (n) => on.has(n),
      { onState: (s) => (nodeState = s) },
    );
    await until(() => devices.list().length === 1);
    expect(nodeState.online).toBe(true);
    expect(devices.list()[0]!.capabilities.map((c) => c.name)).toEqual(["clipboard.set", "big.thing"]);
    expect(await devices.invoke("iphone-node", "clipboard.set", { text: "你好" })).toEqual({ ok: true });
    expect(clip).toBe("你好");
    await expect(devices.invoke("iphone-node", "location.get", {})).rejects.toThrow("没有");
    await expect(devices.invoke("iphone-node", "big.thing", {})).rejects.toThrow("太大");
    // 主人在设置里关掉：重新报，网关那边就没有了
    on.delete("clipboard.set");
    node.advertise();
    await until(() => devices.list()[0]!.capabilities.length === 1);

    // 吊销手机的 owner 令牌：要重新配对
    clients.revoke("iphone");
    await until(() => !!st.unauthorized);
    node.close();
    g.close();
    await gw.close();
    await home.stop();
  });
});
