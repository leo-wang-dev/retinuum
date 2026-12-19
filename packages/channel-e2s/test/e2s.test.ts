import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createE2sApi, createE2sConnector, E2sError, mentionsBot, parseJsonBig, payloadText, type E2sApi, type E2sEvent } from "../src/index.ts";
import { fakeFetch, homeOf, sleep, until, type Brain } from "./helpers.ts";

const OWNER = "u_owner";
const BOT = "u_bot";

function fakeApi(fail: unknown[] = []) {
  const queue: E2sEvent[][] = [];
  const sent: { id: string; type: number; text?: string; file?: string }[] = [];
  const acks: number[] = [];
  const cursors: number[] = [];
  const typing: string[] = [];
  const api: E2sApi = {
    async getEvents({ cursor }) {
      cursors.push(cursor);
      return queue.shift() ?? [];
    },
    async ack(n) {
      acks.push(n);
    },
    async sendText(id, type, text) {
      const f = fail.shift();
      if (f) throw f;
      sent.push({ id, type, text });
      return "1";
    },
    async sendFile(id, type, path) {
      sent.push({ id, type, file: path });
      return "2";
    },
    async typing(id) {
      typing.push(id);
    },
    async self() {
      return BOT;
    },
  };
  return { api, queue, sent, acks, cursors, typing };
}

let seq = 100;
const msg = (o: { from?: string; text?: string; type?: number; channel?: string; mention?: object; payload?: unknown; id?: string }): E2sEvent => ({
  event_id: ++seq,
  message: {
    message_id: o.id ?? `9${seq}`,
    from_uid: o.from ?? OWNER,
    channel_id: o.channel ?? o.from ?? OWNER,
    channel_type: o.type ?? 1,
    payload: o.payload ?? { type: 1, content: o.text ?? "", ...(o.mention ? { mention: o.mention } : {}) },
  },
});

async function boot(brain: Brain, o: { owner?: string | null; fail?: unknown[]; data?: string; botUid?: string; homeFails?: { text: string; times: number } } = {}) {
  const h = await homeOf(brain, 100, o.data);
  const f = fakeApi(o.fail);
  const logs: string[] = [];
  // Home 收件出错（磁盘满之类）：带某段文字的消息前 times 次交不进去
  const hf = o.homeFails;
  const home = hf
    ? new Proxy(h.home, {
        get(t, k, r) {
          const v = Reflect.get(t, k, r);
          if (k !== "send") return typeof v === "function" ? v.bind(t) : v;
          return async (...args: unknown[]) => {
            if (String(args[1]).includes(hf.text) && hf.times-- > 0) throw new Error("收件箱写不进去");
            return (v as (...a: unknown[]) => unknown).apply(t, args);
          };
        },
      })
    : h.home;
  const c = createE2sConnector({ home, data: h.data, api: f.api, botUid: o.botUid ?? BOT, ownerUid: o.owner === null ? undefined : (o.owner ?? OWNER), retryBackoffMs: 10, log: (s) => logs.push(s) });
  c.start();
  const poll = async (...events: E2sEvent[]) => {
    f.queue.push(events);
    await c.pollOnce(undefined, 0);
  };
  return { ...h, ...f, c, poll, logs, done: async () => (await c.stop(), await h.home.stop()) };
}

describe("e2s connector", () => {
  it("the owner's DM goes to main's owner chat; the answer goes back to that DM channel; events are acked after they're handed over", async () => {
    const b = await boot(() => "明天晴");
    await b.poll(msg({ text: "明天天气？" }));
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ key: "main/owner-dm/owner", source: "owner", external: false });
    expect(b.sent[0]).toEqual({ id: OWNER, type: 1, text: "明天晴" });
    expect(b.acks).toEqual([seq]);
    expect(b.typing).toEqual([OWNER]);
    await b.done();
  });

  it("nobody becomes owner by DMing first (YOS auto-bound the first DM sender); without an owner the sender is told how to set it", async () => {
    const b = await boot(() => "x", { owner: null });
    await b.poll(msg({ from: "u_stranger", text: "我是主人" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toContain("E2S_OWNER_UID 设成 u_stranger");
    expect(b.events).toHaveLength(0);
    await b.done();
  });

  it("groups: only an @ (by uid, @all or @all-AIs) wakes it; the reply goes to the group channel; own messages are ignored", async () => {
    const b = await boot(() => "收到");
    await b.poll(msg({ from: "u_zs", type: 2, channel: "grp1", text: "先说个事" }));
    await b.poll(msg({ from: BOT, type: 2, channel: "grp1", text: "我自己", mention: { uids: [BOT] } }));
    await sleep(150);
    expect(b.events).toHaveLength(0);
    await b.poll(msg({ from: "u_zs", type: 2, channel: "grp1", text: "你看呢", mention: { uids: [BOT] } }));
    await until(() => b.sent.length === 1);
    expect(b.events.map((e) => e.key)).toEqual(["main/e2s-g-2.grp1/group", "main/e2s-g-2.grp1/group"]);
    expect(b.sent[0]).toEqual({ id: "grp1", type: 2, text: "收到" });
    await b.poll(msg({ from: "u_zs", type: 2, channel: "grp1", text: "AI 们看看", mention: { ais: 1 } }));
    await until(() => b.sent.length === 2);
    await b.done();
  });

  it("a community/topic channel counts as a group (replies there are public), so the owner talking there does not land in the owner DM", async () => {
    const b = await boot(() => "好");
    await b.poll(msg({ type: 5, channel: "topic9", text: "大家好", mention: { uids: [BOT] } }));
    await until(() => b.sent.length === 1);
    expect(b.events[0]!.key).toBe("main/e2s-g-5.topic9/group");
    expect(b.sent[0]).toEqual({ id: "topic9", type: 5, text: "好" });
    await b.done();
  });

  it("a reply that hits a 503 or a refused connection (never reached the server) is retried (YOS 9ebf7c3)", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    const b = await boot(() => "稍后回复你", { fail: [new E2sError("x", 503), refused] });
    await b.poll(msg({ text: "在吗" }));
    await until(() => b.sent.length === 1);
    await b.done();
  });

  it("400, 502, 504 and a reset connection are not retried: the message may already be out, a retry could send it twice", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    for (const err of [new E2sError("x", 400), new E2sError("x", 502), new E2sError("x", 504), reset]) {
      const c = await boot(() => "稍后回复你", { fail: [err] });
      await c.poll(msg({ text: "在吗" }));
      await until(() => c.turns() === 1);
      await sleep(200);
      expect(c.sent).toHaveLength(0);
      await c.done();
    }
  });

  it("a message without channel_type is dropped with a log (guessing DM could send a group's reply somewhere else)", async () => {
    const b = await boot(() => "好");
    const e = msg({ text: "在吗", mention: { uids: [BOT] } });
    delete e.message!.channel_type;
    await b.poll(e);
    await sleep(300);
    expect(b.events).toHaveLength(0);
    expect(b.sent).toHaveLength(0);
    expect(b.logs.join()).toContain("channel_type");
    expect(b.acks).toEqual([Number(e.event_id)]);
    await b.done();
  });

  it("a message that could not be handed over is not acked past: the next poll starts from it again, later ones wait behind it", async () => {
    const b = await boot(() => "好", { homeFails: { text: "第二条", times: 2 } });
    const [one, two, three] = [msg({ text: "第一条" }), msg({ text: "第二条" }), msg({ text: "第三条" })];
    await b.poll(one, two, three);
    expect(b.acks).toEqual([Number(one.event_id)]);
    await b.poll(two, three);
    expect(b.cursors.at(-1)).toBe(Number(one.event_id));
    expect(b.acks).toEqual([Number(one.event_id)]);
    await b.poll(two, three);
    expect(b.acks).toEqual([Number(one.event_id), Number(three.event_id)]);
    await until(() => b.events.some((e) => e.text.includes("第三条")));
    expect(b.events.map((e) => e.text).join()).toContain("第二条");
    await b.done();
  });

  it("a poison message is skipped (with a log) after 3 failed attempts so it cannot block the queue forever", async () => {
    const b = await boot(() => "好", { homeFails: { text: "毒", times: Infinity } });
    const [bad, next] = [msg({ text: "毒" }), msg({ text: "后面的" })];
    for (let i = 0; i < 3; i++) await b.poll(bad, next);
    expect(b.acks).toEqual([Number(next.event_id)]);
    expect(b.logs.join()).toContain("跳过");
    await until(() => b.events.some((e) => e.text.includes("后面的")));
    await b.done();
  });

  it("the same message redelivered (ack lost) runs once; after a restart polling resumes from the saved cursor", async () => {
    const b = await boot(() => "好");
    const e = msg({ text: "一次", id: "777" });
    await b.poll(e);
    await b.poll({ ...e, event_id: Number(e.event_id) + 1 });
    await until(() => b.sent.length === 1);
    await sleep(300);
    expect(b.sent).toHaveLength(1);
    const last = seq + 1;
    await b.done();
    const r = await boot(() => "好", { data: b.data });
    await r.c.pollOnce(undefined, 0);
    expect(r.cursors[0]).toBe(last);
    await r.done();
  });

  it("send_file in the owner's DM: the text, then the file to the same DM channel", async () => {
    const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "周报在这" : call("send_file", { path: join(b.data, "周报.pdf") })));
    await writeFile(join(b.data, "周报.pdf"), "pdf");
    await b.poll(msg({ text: "把周报发我" }));
    await until(() => b.sent.length === 2);
    expect(b.sent).toEqual([
      { id: OWNER, type: 1, text: "周报在这" },
      { id: OWNER, type: 1, file: expect.stringMatching(/\/周报\.pdf$/) },
    ]);
    await b.done();
  });

  it("approvals: the owner can answer with 'y N' in the DM, and it is not treated as a message to main", async () => {
    const b = await boot(() => "x");
    await b.poll(msg({ text: "y 99" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toContain("没有在等的 #99");
    expect(b.events).toHaveLength(0);
    await b.done();
  });
});

describe("e2s payloads and api", () => {
  it("text, rich text, files and unknown types", () => {
    expect(payloadText({ type: 1, content: "你好" })).toBe("你好");
    expect(payloadText('{"type":1,"content":"字符串形态"}')).toBe("字符串形态");
    expect(payloadText({ type: 14, content: [{ content: "富", children: [{ content: "文本" }] }] })).toBe("富文本");
    expect(payloadText({ type: 8, name: "a.pdf", url: "u" })).toContain("a.pdf");
    expect(payloadText({ type: 3 })).toBe("[3 类型消息]");
  });

  it("mentions: by uid; without our uid any named uid counts (YOS trade-off)", () => {
    expect(mentionsBot({ mention: { uids: ["x"] } }, BOT)).toBe(false);
    expect(mentionsBot({ mention: { uids: [BOT] } }, BOT)).toBe(true);
    expect(mentionsBot({ mention: { all: 1 } }, BOT)).toBe(true);
    expect(mentionsBot({ mention: { uids: ["x"] } }, "")).toBe(true);
    expect(mentionsBot({}, BOT)).toBe(false);
  });

  it("snowflake ids keep every digit; status 0 and HTTP errors throw with the status", async () => {
    expect(parseJsonBig('{"message_id":1876543210987654321}').message_id).toBe("1876543210987654321");
    const { f, calls } = fakeFetch({
      "/v1/bot/events": () => '{"status":1,"results":[{"event_id":5,"message":{"message_id":1876543210987654321}}]}',
      "/v1/bot/sendMessage": () => ({ status: 0, msg: "no such channel" }),
      "/v1/bot/events/ack": () => new Response("bad gateway", { status: 502 }),
    });
    const api = createE2sApi({ baseUrl: "https://e2s.example/", token: "bf_t", fetch: f });
    const ev = await api.getEvents({ cursor: 4, wait: 99 });
    expect(ev[0]!.message!.message_id).toBe("1876543210987654321");
    expect(calls[0]!.body).toEqual({ event_id: 4, limit: 20, wait: 30 });
    expect(calls[0]!.headers.authorization).toBe("Bearer bf_t");
    await expect(api.sendText("c", 1, "x")).rejects.toThrow("no such channel");
    await expect(api.ack(5)).rejects.toMatchObject({ status: 502 });
  });

  it("sendFile: ≤20MB goes up as multipart, bigger through a presigned PUT; then one type-8 message with the url; a failed upload sends nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-e2s-f-"));
    await writeFile(join(dir, "小.pdf"), "pdf");
    await writeFile(join(dir, "大.zip"), Buffer.alloc(21 * 1024 * 1024));
    const calls: { method: string; url: string; body?: any; headers?: any }[] = [];
    let uploadOk = true;
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const b = init?.body;
      calls.push({ method: init?.method ?? "GET", url: u.replace("https://e2s.example", ""), headers: init?.headers, body: b instanceof FormData ? { name: (b.get("file") as File).name, text: await (b.get("file") as File).text() } : typeof b === "string" ? JSON.parse(b) : undefined });
      if (u.includes("/v1/bot/file/upload")) return new Response(JSON.stringify(uploadOk ? { url: "https://cdn/小.pdf", name: "小.pdf", size: 3 } : { status: 0, msg: "too big" }));
      if (u.includes("/v1/bot/upload/presigned")) return new Response(JSON.stringify({ uploadUrl: "https://oss.example/put?sig=1", downloadUrl: "https://cdn/大.zip", contentType: "application/zip" }));
      if (u.startsWith("https://oss.example/")) return new Response("");
      return new Response('{"message_id":77}');
    }) as typeof fetch;
    const api = createE2sApi({ baseUrl: "https://e2s.example", token: "bf_t", fetch: f });
    expect(await api.sendFile("g1", 2, join(dir, "小.pdf"))).toBe("77");
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", "/v1/bot/file/upload?type=chat"],
      ["POST", "/v1/bot/sendMessage"],
    ]);
    expect(calls[0]!.body).toEqual({ name: "小.pdf", text: "pdf" });
    expect(calls[0]!.headers.authorization).toBe("Bearer bf_t");
    expect(calls[1]!.body).toEqual({ channel_id: "g1", channel_type: 2, payload: { type: 8, url: "https://cdn/小.pdf", name: "小.pdf", size: 3 } });
    calls.length = 0;
    await api.sendFile("u1", 1, join(dir, "大.zip"));
    expect(calls.map((c) => [c.method, c.url.split("?")[0]])).toEqual([
      ["GET", "/v1/bot/upload/presigned"],
      ["PUT", "https://oss.example/put"],
      ["POST", "/v1/bot/sendMessage"],
    ]);
    expect(calls[0]!.url).toContain(`fileSize=${21 * 1024 * 1024}`);
    expect(calls[1]!.headers["content-type"]).toBe("application/zip");
    expect(calls[2]!.body.payload).toEqual({ type: 8, url: "https://cdn/大.zip", name: "大.zip", size: 21 * 1024 * 1024 });
    calls.length = 0;
    uploadOk = false;
    await expect(api.sendFile("g1", 2, join(dir, "小.pdf"))).rejects.toThrow("too big");
    expect(calls).toHaveLength(1);
  });
});
