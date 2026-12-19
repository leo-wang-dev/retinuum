import { describe, expect, it } from "vitest";
import { createWecomSocket, WecomError, type WecomFrame, type WsLike } from "../src/index.ts";

/** 假的企微服务端：记下收到的帧，按规则回执。 */
function fakeServer(rule: (f: WecomFrame) => object | undefined = () => ({ errcode: 0, errmsg: "ok" }), o: { halfOpen?: boolean } = {}) {
  const sockets: FakeWs[] = [];
  const sent: WecomFrame[] = [];
  class FakeWs implements WsLike {
    readyState = 0;
    private fns: Record<string, ((ev: any) => void)[]> = {};
    constructor(readonly url: string) {
      sockets.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.emit("open", {});
      }, 1);
    }
    addEventListener(t: string, fn: (ev: any) => void) {
      (this.fns[t] ??= []).push(fn);
    }
    emit(t: string, ev: any) {
      for (const fn of this.fns[t] ?? []) fn(ev);
    }
    push(f: object) {
      this.emit("message", { data: JSON.stringify(f) });
    }
    send(data: string) {
      const f = JSON.parse(data) as WecomFrame;
      sent.push(f);
      const ack = rule(f);
      if (ack) setTimeout(() => this.push({ headers: { req_id: f.headers.req_id }, ...ack }), 1);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      // 半开的 TCP：close 帧没人回，close 事件要等很久（这里永远不来）
      if (!o.halfOpen) setTimeout(() => this.emit("close", {}), 1);
    }
  }
  return { sockets, sent, WebSocket: FakeWs };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("wecom socket", () => {
  it("subscribes with bot id + secret, then requests resolve on their ack and callbacks are handed on", async () => {
    const s = fakeServer();
    const frames: WecomFrame[] = [];
    const ws = createWecomSocket({ botId: "bot", secret: "sec", WebSocket: s.WebSocket, onFrame: (f) => frames.push(f) });
    await ws.connect();
    expect(s.sent[0]).toMatchObject({ cmd: "aibot_subscribe", body: { bot_id: "bot", secret: "sec" } });
    const r = await ws.request("aibot_send_msg", { chatid: "u1" });
    expect(r.errcode).toBe(0);
    s.sockets[0]!.push({ cmd: "aibot_msg_callback", headers: { req_id: "r1" }, body: { msgid: "m1" } });
    expect(frames.map((f) => f.body.msgid)).toEqual(["m1"]);
    ws.close();
  });

  it("first subscribe rejected (wrong secret) fails connect and does not retry", async () => {
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 40001, errmsg: "invalid secret" } : { errcode: 0 }));
    const ws = createWecomSocket({ botId: "bot", secret: "bad", WebSocket: s.WebSocket, onFrame: () => {}, reconnectMs: { min: 5, max: 10 } });
    await expect(ws.connect()).rejects.toThrow("40001");
    await sleep(60);
    expect(s.sockets).toHaveLength(1);
  });

  it("a non-zero errcode is a WecomError (platform said no); no ack is a plain timeout error", async () => {
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 0 } : f.cmd === "bad" ? { errcode: 93000, errmsg: "expired" } : undefined));
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, timeoutMs: 30 });
    await ws.connect();
    const e1 = await ws.request("bad", {}).catch((e) => e);
    expect(e1).toBeInstanceOf(WecomError);
    expect(e1.code).toBe(93000);
    const e2 = await ws.request("silent", {}).catch((e) => e);
    expect(e2).not.toBeInstanceOf(WecomError);
    expect(e2.message).toContain("没回执");
    ws.close();
  });

  it("a rate-limit errcode (45009) is retried after a short wait, a bounded number of times; other refusals are not", async () => {
    let limited = 2;
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 0 } : f.cmd === "busy" && limited-- > 0 ? { errcode: 45009, errmsg: "api freq out of limit" } : f.cmd === "always" ? { errcode: 45009 } : f.cmd === "bad" ? { errcode: 93000 } : { errcode: 0 }));
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, rateLimitBaseMs: 1 });
    await ws.connect();
    expect((await ws.request("busy", {})).errcode).toBe(0);
    expect(s.sent.filter((f) => f.cmd === "busy")).toHaveLength(3);
    await expect(ws.request("always", {})).rejects.toThrow("45009");
    expect(s.sent.filter((f) => f.cmd === "always")).toHaveLength(4);
    await expect(ws.request("bad", {})).rejects.toThrow("93000");
    expect(s.sent.filter((f) => f.cmd === "bad")).toHaveLength(1);
    ws.close();
  });

  it("requests sharing a req_id go one after another (acks only carry the req_id)", async () => {
    const order: string[] = [];
    const s = fakeServer((f) => {
      order.push(`send ${f.body?.n ?? f.cmd}`);
      return { errcode: 0 };
    });
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {} });
    await ws.connect();
    order.length = 0;
    await Promise.all([ws.request("aibot_respond_msg", { n: 1 }, "same").then(() => order.push("ack 1")), ws.request("aibot_respond_msg", { n: 2 }, "same").then(() => order.push("ack 2"))]);
    expect(order).toEqual(["send 1", "ack 1", "send 2", "ack 2"]);
    ws.close();
  });

  it("reconnects after the connection drops; pending requests fail instead of hanging", async () => {
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 0 } : undefined));
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, reconnectMs: { min: 5, max: 10 } });
    await ws.connect();
    const p = ws.request("aibot_send_msg", {}).catch((e) => e);
    await sleep(0);
    s.sockets[0]!.close();
    expect((await p).message).toContain("断开");
    await sleep(50);
    expect(s.sockets).toHaveLength(2);
    expect(s.sent.filter((f) => f.cmd === "aibot_subscribe")).toHaveLength(2);
    ws.close();
  });

  it("missed heartbeats close the dead connection so it reconnects", async () => {
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 0 } : undefined));
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, heartbeatMs: 10, reconnectMs: { min: 5, max: 10 } });
    await ws.connect();
    const end = Date.now() + 3000;
    while (s.sockets.length < 2 && Date.now() < end) await sleep(10);
    expect(s.sent.some((f) => f.cmd === "ping")).toBe(true);
    expect(s.sockets.length).toBeGreaterThan(1);
    ws.close();
  });

  it("missed heartbeats on a half-open connection (close event never comes): reconnects anyway, pending requests fail", async () => {
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 0 } : undefined), { halfOpen: true });
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, heartbeatMs: 10, timeoutMs: 5000, reconnectMs: { min: 5, max: 10 } });
    await ws.connect();
    const p = ws.request("aibot_send_msg", {}).catch((e) => e);
    const end = Date.now() + 1000;
    while (s.sockets.length < 2 && Date.now() < end) await sleep(10);
    expect(s.sockets.length).toBeGreaterThan(1);
    expect((await p).message).toContain("断开");
    ws.close();
  });

  it("onReady fires on every successful subscribe (first connect and each reconnect)", async () => {
    const s = fakeServer((f) => (f.cmd === "aibot_subscribe" ? { errcode: 0 } : undefined));
    let ready = 0;
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, onReady: () => ready++, reconnectMs: { min: 5, max: 10 } });
    await ws.connect();
    expect(ready).toBe(1);
    s.sockets[0]!.close();
    const end = Date.now() + 1000;
    while (ready < 2 && Date.now() < end) await sleep(10);
    expect(ready).toBe(2);
    ws.close();
  });

  it("kicked off by a newer connection (disconnected_event): stops for good instead of fighting it", async () => {
    const s = fakeServer();
    let replaced = 0;
    const ws = createWecomSocket({ botId: "b", secret: "s", WebSocket: s.WebSocket, onFrame: () => {}, onReplaced: () => replaced++, reconnectMs: { min: 5, max: 10 } });
    await ws.connect();
    s.sockets[0]!.push({ cmd: "aibot_event_callback", headers: { req_id: "e" }, body: { event: { eventtype: "disconnected_event" } } });
    await sleep(50);
    expect(replaced).toBe(1);
    expect(s.sockets).toHaveLength(1);
    ws.close();
  });
});
