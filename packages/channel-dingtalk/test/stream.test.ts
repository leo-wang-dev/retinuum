import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { startStream, type StreamSocket } from "../src/stream.ts";

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

class FakeSocket extends EventEmitter implements StreamSocket {
  sent: any[] = [];
  pings = 0;
  terminated = false;
  constructor(readonly url: string) {
    super();
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  ping() {
    this.pings++;
  }
  terminate() {
    this.terminated = true;
    this.emit("close", 1006);
  }
  frame(f: object) {
    this.emit("message", Buffer.from(JSON.stringify(f)));
  }
}

function rig(opens: (n: number) => Response | Promise<Response> = () => new Response(JSON.stringify({ endpoint: "wss://wss-open-connection.dingtalk.com/connect", ticket: "tk/1" }))) {
  const sockets: FakeSocket[] = [];
  const bodies: any[] = [];
  const f = (async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.dingtalk.com/v1.0/gateway/connections/open");
    bodies.push(JSON.parse(String(init.body)));
    return opens(bodies.length);
  }) as unknown as typeof fetch;
  const socket = (url: string) => {
    const s = new FakeSocket(url);
    sockets.push(s);
    queueMicrotask(() => s.emit("open"));
    return s;
  };
  return { f, socket, sockets, bodies };
}
const robotFrame = (id: string, data: object) => ({ specVersion: "1.0", type: "CALLBACK", headers: { topic: "/v1.0/im/bot/messages/get", messageId: id, contentType: "application/json" }, data: JSON.stringify(data) });

describe("dingtalk stream", () => {
  it("opens a connection subscribed to robot messages and connects with the ticket", async () => {
    const r = rig();
    const s = startStream({ clientId: "ding_app", clientSecret: "sec", onMessage: () => {}, fetch: r.f, socket: r.socket });
    await until(() => r.sockets.length === 1);
    expect(r.bodies[0]).toMatchObject({ clientId: "ding_app", clientSecret: "sec" });
    expect(r.bodies[0].subscriptions).toContainEqual({ type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" });
    expect(r.sockets[0]!.url).toBe("wss://wss-open-connection.dingtalk.com/connect?ticket=tk%2F1");
    s.stop();
  });

  it("acks a robot message at once, before handling finishes (no redelivery while the model works); a bad frame is acked too", async () => {
    const r = rig();
    let release!: () => void;
    const got: any[] = [];
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: (m) => (got.push(m), new Promise<void>((ok) => (release = ok))) });
    await until(() => r.sockets.length === 1);
    const ws = r.sockets[0]!;
    ws.frame(robotFrame("m1", { msgId: "msg1", msgtype: "text" }));
    await until(() => got.length === 1);
    expect(ws.sent).toEqual([{ code: 200, headers: { contentType: "application/json", messageId: "m1" }, message: "OK", data: JSON.stringify({ response: null }) }]);
    release();
    ws.frame({ type: "CALLBACK", headers: { topic: "/v1.0/im/bot/messages/get", messageId: "m2" }, data: "{not json" });
    await until(() => ws.sent.length === 2);
    expect(ws.sent[1].headers.messageId).toBe("m2");
    expect(got).toHaveLength(1);
    s.stop();
  });

  it("onMessage is called (and gets to store the message) before the ack goes out", async () => {
    const r = rig();
    let acksBefore = -1;
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: () => void (acksBefore = r.sockets[0]!.sent.length) });
    await until(() => r.sockets.length === 1);
    const ws = r.sockets[0]!;
    ws.frame(robotFrame("m1", { msgId: "msg1", msgtype: "text" }));
    await until(() => ws.sent.length === 1);
    expect(acksBefore).toBe(0);
    s.stop();
  });

  it("answers the server's ping, acks other events, and reconnects when told to disconnect", async () => {
    const r = rig();
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: () => {}, backoffMs: 5 });
    await until(() => r.sockets.length === 1);
    const ws = r.sockets[0]!;
    ws.frame({ type: "SYSTEM", headers: { topic: "ping", messageId: "p1" }, data: '{"opaque":"x"}' });
    expect(ws.sent[0]).toEqual({ code: 200, headers: { topic: "ping", messageId: "p1" }, message: "OK", data: '{"opaque":"x"}' });
    ws.frame({ type: "EVENT", headers: { topic: "chat_update", messageId: "e1" }, data: "{}" });
    expect(ws.sent[1]).toMatchObject({ code: 200, headers: { messageId: "e1" } });
    ws.frame({ type: "SYSTEM", headers: { topic: "disconnect", messageId: "d1" }, data: "{}" });
    await until(() => r.sockets.length === 2);
    s.stop();
  });

  it("keeps retrying when opening fails (503, null endpoint, network), never gives up (YOS stream client)", async () => {
    const r = rig((n) => {
      if (n === 1) return new Response(JSON.stringify({ code: "ServiceUnavailable" }), { status: 503 });
      if (n === 2) return new Response(JSON.stringify({ endpoint: null, ticket: null }));
      if (n === 3) throw new Error("ECONNRESET");
      return new Response(JSON.stringify({ endpoint: "wss://wss-open-connection.dingtalk.com/connect", ticket: "t" }));
    });
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: () => {}, backoffMs: 2 });
    await until(() => r.sockets.length === 1);
    expect(r.bodies).toHaveLength(4);
    s.stop();
  });

  it("asks again when DingTalk hands out a private-network endpoint (YOS), using it only as the last resort", async () => {
    const r = rig((n) => new Response(JSON.stringify({ endpoint: n < 3 ? "wss://10.0.0.8/connect" : "wss://wss-open-connection.dingtalk.com/connect", ticket: "t" })));
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: () => {}, backoffMs: 2 });
    await until(() => r.sockets.length === 1);
    expect(r.sockets[0]!.url).toContain("wss-open-connection.dingtalk.com");
    s.stop();
    const p = rig(() => new Response(JSON.stringify({ endpoint: "wss://192.168.1.2/connect", ticket: "t" })));
    const s2 = startStream({ clientId: "a", clientSecret: "b", fetch: p.f, socket: p.socket, onMessage: () => {}, backoffMs: 2 });
    await until(() => p.sockets.length === 1);
    expect(p.sockets[0]!.url).toContain("192.168.1.2");
    s2.stop();
  });

  it("a socket that goes silent is dropped and reconnected (watchdog); pongs keep it alive", async () => {
    const r = rig();
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: () => {}, backoffMs: 2, pingMs: 10, deadMs: 60 });
    await until(() => r.sockets.length === 1);
    const ws = r.sockets[0]!;
    const keep = setInterval(() => ws.emit("pong"), 5);
    await new Promise((ok) => setTimeout(ok, 150));
    expect(ws.pings).toBeGreaterThan(3);
    expect(ws.terminated).toBe(false);
    clearInterval(keep);
    await until(() => ws.terminated && r.sockets.length === 2);
    s.stop();
  });

  it("after stop, a closed socket is not reconnected", async () => {
    const r = rig();
    const s = startStream({ clientId: "a", clientSecret: "b", fetch: r.f, socket: r.socket, onMessage: () => {}, backoffMs: 2 });
    await until(() => r.sockets.length === 1);
    s.stop();
    expect(r.sockets[0]!.terminated).toBe(true);
    await new Promise((ok) => setTimeout(ok, 50));
    expect(r.sockets).toHaveLength(1);
  });
});
