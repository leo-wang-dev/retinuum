import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { connectGateway, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { addHook, verify, webhookRoute } from "../src/index.ts";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

async function boot() {
  const data = await mkdtemp(join(tmpdir(), "rt-hook-"));
  const seen: string[] = [];
  const home = await startHome({
    data,
    ownerId: "leo",
    inbox: { debounceMs: 0 },
    llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async (ctx) => (seen.push(JSON.stringify(ctx.messages.at(-1)?.content)), fauxAssistantMessage("看到了")) },
  });
  const gw = await serveGateway(home, { token: "owner-token", routes: [webhookRoute(data)] });
  return { data, home, seen, base: `http://127.0.0.1:${gw.port}`, ws: `ws://127.0.0.1:${gw.port}`, done: async () => (await gw.close(), await home.stop()) };
}

describe("webhook", () => {
  it("a signed GitHub delivery wakes the persona's owner thread as an outside event; the same delivery twice runs once; a bad signature is 401", async () => {
    const b = await boot();
    const h = addHook(b.data, { name: "gh", persona: "main", signature: "github", events: ["push"] });
    const body = JSON.stringify({ ref: "refs/heads/main", pusher: { name: "leo" } });
    const sig = `sha256=${createHmac("sha256", h.secret).update(body).digest("hex")}`;
    const post = (headers: Record<string, string>, path = "/hooks/gh") => fetch(b.base + path, { method: "POST", body, headers: { "x-github-event": "push", "x-github-delivery": "d-1", ...headers } });
    expect((await post({ "x-hub-signature-256": "sha256=00" })).status).toBe(401);
    expect((await post({ "x-hub-signature-256": sig }, "/hooks/gh?token=x")).status).toBe(400);
    const r = await post({ "x-hub-signature-256": sig });
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ accepted: true, duplicate: false });
    expect(await (await post({ "x-hub-signature-256": sig })).json()).toEqual({ accepted: true, duplicate: true });
    await until(() => b.home.recentTurns().length === 1);
    const t = b.home.recentTurns()[0]!;
    expect(t.key.thread).toBe("owner-dm");
    expect(t.sources).toEqual(["event"]);
    expect(t.msgIds).toEqual(["hook:gh:d-1"]);
    expect(b.seen.join()).toContain("webhook gh 事件 push");
    expect(b.seen.join()).toContain("refs/heads/main");
    // 不收的事件
    const other = await fetch(b.base + "/hooks/gh", { method: "POST", body, headers: { "x-github-event": "issues", "x-github-delivery": "d-2", "x-hub-signature-256": sig } });
    expect(await other.json()).toMatchObject({ accepted: false });
    await b.done();
  });

  it("bad signatures count toward the limit: after 20 junk posts junk gets 429, but the owner still connects and a validly signed delivery still lands", async () => {
    const b = await boot();
    const h = addHook(b.data, { name: "gh", persona: "main", signature: "github" });
    const body = JSON.stringify({ ok: 1 });
    const sig = `sha256=${createHmac("sha256", h.secret).update(body).digest("hex")}`;
    const post = (s: string) => fetch(b.base + "/hooks/gh", { method: "POST", body, headers: { "x-github-delivery": "d-9", "x-hub-signature-256": s } });
    for (let i = 0; i < 20; i++) expect((await fetch(b.base + "/hooks/x", { method: "POST", body: "junk" })).status).toBe(401);
    expect((await post("sha256=00")).status).toBe(429);
    const owner = await connectGateway(b.ws, "owner-token");
    expect((await post(sig)).status).toBe(202);
    await owner.stop();
    await b.done();
  });

  it("without a delivery id, identical payloads (a doorbell, a repeating alert) each run", async () => {
    const b = await boot();
    const h = addHook(b.data, { name: "bell", persona: "main", signature: "bearer" });
    const ring = () => fetch(b.base + "/hooks/bell", { method: "POST", body: '{"ring":1}', headers: { authorization: `Bearer ${h.secret}` } }).then((r) => r.json());
    expect(await ring()).toEqual({ accepted: true, duplicate: false });
    expect(await ring()).toEqual({ accepted: true, duplicate: false });
    await until(() => b.home.recentTurns().flatMap((t) => t.msgIds).length === 2);
    await b.done();
  });

  it("a hook whose persona no longer exists → 404 (not 500), counted as a failure", async () => {
    const b = await boot();
    const h = addHook(b.data, { name: "gone", persona: "nobody", signature: "bearer" });
    const post = () => fetch(b.base + "/hooks/gone", { method: "POST", body: "{}", headers: { authorization: `Bearer ${h.secret}` } });
    for (let i = 0; i < 20; i++) expect((await post()).status).toBe(404);
    expect((await fetch(b.base + "/hooks/x", { method: "POST", body: "{}" })).status).toBe(429);
    await b.done();
  });

  it("Standard Webhooks through the route: the same webhook-id twice runs once", async () => {
    const b = await boot();
    const h = addHook(b.data, { name: "sw", persona: "main", signature: "standard" });
    const body = '{"alert":"disk"}';
    const ts = Math.floor(Date.now() / 1000);
    const sign = (id: string) => `v1,${createHmac("sha256", Buffer.from(h.secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${ts}.`).update(body).digest("base64")}`;
    const post = (id: string) => fetch(b.base + "/hooks/sw", { method: "POST", body, headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": sign(id) } }).then((r) => r.json());
    expect(await post("msg_1")).toEqual({ accepted: true, duplicate: false });
    expect(await post("msg_1")).toEqual({ accepted: true, duplicate: true });
    expect(await post("msg_2")).toEqual({ accepted: true, duplicate: false });
    await until(() => b.home.recentTurns().flatMap((t) => t.msgIds).length === 2);
    await b.done();
  });

  it("Standard Webhooks: signature over id.timestamp.body; a timestamp more than 5 minutes off is refused (replay)", () => {
    const h = { name: "s", persona: "main", signature: "standard" as const, secret: `whsec_${Buffer.from("k".repeat(24)).toString("base64")}` };
    const body = Buffer.from('{"a":1}');
    const sign = (ts: number) => `v1,${createHmac("sha256", Buffer.from("k".repeat(24))).update(`m1.${ts}.`).update(body).digest("base64")}`;
    const now = Date.now();
    const ts = Math.floor(now / 1000);
    expect(verify(h, { "webhook-id": "m1", "webhook-timestamp": String(ts), "webhook-signature": `v1,xx ${sign(ts)}` }, body, now)).toBe(true);
    expect(verify(h, { "webhook-id": "m1", "webhook-timestamp": String(ts - 600), "webhook-signature": sign(ts - 600) }, body, now)).toBe(false);
    expect(verify(h, { "webhook-id": "m2", "webhook-timestamp": String(ts), "webhook-signature": sign(ts) }, body, now)).toBe(false);
    const bearer = { ...h, signature: "bearer" as const, secret: "abc" };
    expect(verify(bearer, { authorization: "Bearer abc" }, body)).toBe(true);
    expect(verify(bearer, { authorization: "Bearer abd" }, body)).toBe(false);
  });
});
