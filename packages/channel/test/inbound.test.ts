import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInboundQueue, rateLimitWait } from "../src/index.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("inbound queue (push-style channels: on disk before the platform is told 'got it')", () => {
  it("accept() has the message on disk before it returns; a restarted queue replays what was not handed over", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-inq-"));
    const a = createInboundQueue<{ text: string }>({ data, name: "test", handle: () => new Promise(() => {}) }); // 交接中进程死了
    void a.accept("m1", { text: "你好" });
    expect(await readFile(join(data, "channels", "test-inbound.json"), "utf8")).toContain("你好");
    const got: string[] = [];
    const b = createInboundQueue<{ text: string }>({ data, name: "test", handle: async (m) => void got.push(m.text) });
    await b.replay();
    expect(got).toEqual(["你好"]);
    expect(JSON.parse(await readFile(join(data, "channels", "test-inbound.json"), "utf8")).items).toEqual([]);
  });

  it("a failed hand-over stays queued for the next replay; a message that keeps failing is dropped after a few replays", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-inq-"));
    let calls = 0;
    const logs: string[] = [];
    const q = () => createInboundQueue({ data, name: "test", handle: async () => (calls++, Promise.reject(new Error("网关断了"))), log: (s) => logs.push(s) });
    await expect(q().accept("m1", { x: 1 })).rejects.toThrow("网关断了");
    for (let i = 0; i < 5; i++) await q().replay();
    expect(calls).toBe(4); // 第一次 + 重放 3 次
    expect(logs.some((l) => l.includes("丢掉"))).toBe(true);
  });

  it("the same id while it is still being handed over is not handled twice (platform redelivery)", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-inq-"));
    let calls = 0;
    const q = createInboundQueue({ data, name: "test", handle: async () => void (calls++, await sleep(50)) });
    await Promise.all([q.accept("m1", {}), q.accept("m1", {}), q.replay()]);
    expect(calls).toBe(1);
  });
  it("replay skips an item a live redelivery finished meanwhile (no second run)", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-inq-"));
    const a = createInboundQueue<string>({ data, name: "test", handle: () => new Promise(() => {}) });
    void a.accept("m1", "一");
    void a.accept("m2", "二");
    const calls: string[] = [];
    const b = createInboundQueue<string>({ data, name: "test", handle: async (m) => void (calls.push(m), await sleep(m === "一" ? 30 : 0)) });
    const r1 = b.replay(); // 正在跑 m1
    await sleep(5);
    await b.accept("m2", "二"); // 平台重推 m2，现场做完了
    await r1;
    expect(calls).toEqual(["一", "二"]);
  });

  it("a replay started while another is running (reconnect) waits for it instead of handing over in parallel, out of order", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-inq-"));
    const a = createInboundQueue<string>({ data, name: "test", handle: () => new Promise(() => {}) });
    void a.accept("m1", "一");
    void a.accept("m2", "二");
    const calls: string[] = [];
    const b = createInboundQueue<string>({ data, name: "test", handle: async (m) => void (calls.push(m), await sleep(m === "一" ? 30 : 0), calls.push(`${m}完`)) });
    await Promise.all([b.replay(), b.replay()]);
    expect(calls).toEqual(["一", "一完", "二", "二完"]);
  });
});

describe("rateLimitWait", () => {
  it("honours Retry-After (seconds or a date), otherwise backs off; gives up after the last try; capped", () => {
    expect(rateLimitWait(0, "2")).toBe(2000);
    expect(rateLimitWait(0, new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
    expect(rateLimitWait(0, null, 100)).toBe(100);
    expect(rateLimitWait(2, null, 100)).toBe(400);
    expect(rateLimitWait(3, "1")).toBeUndefined();
    expect(rateLimitWait(0, "3600")).toBe(60_000);
  });
});
