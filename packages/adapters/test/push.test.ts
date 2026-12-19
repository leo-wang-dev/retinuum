import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { openClients, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { startPush } from "../src/index.ts";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

describe("push", () => {
  it("an approval is pushed to subscribed devices with a signed one-tap answer for that approval only; ntfy gets a content-free heads-up", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-push-"));
    let step = 0;
    const brain = (ctx: Context) => {
      if (ctx.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("跑完了");
      return ++step === 1 ? fauxAssistantMessage(fauxToolCall("bash", { command: "echo 机密内容" }, { id: "c1" }), { stopReason: "toolUse" }) : fauxAssistantMessage("好");
    };
    const home = await startHome({ data, ownerId: "leo", inbox: { debounceMs: 0 }, tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async (c) => brain(c) } });
    const pushed: { endpoint: string; payload: any }[] = [];
    const ntfy: { body: string; headers: any }[] = [];
    const push = startPush(home, {
      data,
      ntfyUrl: "https://ntfy.example/topic",
      consoleUrl: "https://home.example",
      send: async (sub, payload) => void pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }),
      fetch: (async (_u: string, init: any) => (ntfy.push({ body: init.body, headers: init.headers }), { ok: true, status: 200 })) as any,
    });
    const clients = openClients(data, "owner-token");
    const gw = await serveGateway(home, { token: "owner-token", clients, routes: [push.route] });
    const base = `http://127.0.0.1:${gw.port}`;
    expect((await fetch(`${base}/push/key`)).status).toBe(401);
    const { key } = (await (await fetch(`${base}/push/key`, { headers: { authorization: "Bearer owner-token" } })).json()) as { key: string };
    expect(key.length).toBeGreaterThan(40);
    expect((await stat(join(data, "push", "vapid.json"))).mode & 0o777).toBe(0o600);
    const sub = { endpoint: "https://push.example/abc", keys: { p256dh: "p", auth: "a" } };
    expect((await fetch(`${base}/push/subscribe`, { method: "POST", body: JSON.stringify(sub), headers: { authorization: "Bearer owner-token" } })).status).toBe(200);
    // 外部内容 → bash 要批：群里的访客来信让这一轮沾染
    await home.send({ persona: "main", thread: "group-x", trust: { kind: "group", id: "g" } }, "帮我跑一下", { source: "channel", external: true });
    await until(() => pushed.length === 1);
    const p = pushed[0]!.payload;
    expect(p.title).toContain("等你批");
    expect(p.url).toMatch(/^\/approve\/\d+$/);
    expect(ntfy[0]!.body).toMatch(/^#\d+ 等你批$/);
    expect(JSON.stringify(ntfy)).not.toContain("机密内容");
    expect(ntfy[0]!.headers.Click).toBe(`https://home.example${p.url}`);
    // 伪造签名、改 seq：不行
    const post = (b: object) => fetch(`${base}/push/answer`, { method: "POST", body: JSON.stringify(b) });
    expect((await post({ ...p.approval, sig: "x".repeat(43), choice: "once" })).status).toBe(403);
    expect((await post({ ...p.approval, seq: p.approval.seq + 1, choice: "once" })).status).toBe(403);
    expect((await post({ ...p.approval, choice: "always" })).status).toBe(403); // 锁屏上不给「以后都可以」
    const ok = await post({ ...p.approval, choice: "once" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true });
    expect([403, 409]).toContain((await post({ ...p.approval, choice: "deny" })).status); // 答过了
    await until(() => home.recentTurns().some((t) => t.text === "跑完了"));
    expect(JSON.parse(await readFile(join(data, "push", "subscriptions.json"), "utf8"))[0].device).toBe("owner");
    push.stop();
    await gw.close();
    await home.stop();
  });
});
