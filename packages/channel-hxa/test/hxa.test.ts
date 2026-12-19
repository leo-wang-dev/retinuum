import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createHxaConnector, hubBotName, type HxaClient, type HxaDm, type HxaThreadMessage } from "../src/index.ts";
import { homeOf, sleep, until, userText, type Brain } from "./helpers.ts";

const BOT = "bot-me";
const HUB = "https://hub.example";

function fakeClient(backlog: { threads?: Record<string, HxaThreadMessage[]>; dms?: Record<string, HxaDm[]> } = {}, fail: { thread?: string } = {}) {
  const sent: { op: string; to: string; text?: string; replyTo?: string; parts?: unknown[] }[] = [];
  const uploads: { name: string; bytes: string; mime?: string }[] = [];
  const downloads: string[] = [];
  const since: number[] = [];
  const fetches: { id: string; since: number; limit?: number }[] = [];
  // 像 Hub：since 之后的按时间排，不给 limit 时一页 50 条
  const page = <T extends { created_at?: number }>(xs: T[], o: { since: number; limit?: number }) =>
    xs.filter((m) => (m.created_at ?? 0) > o.since).sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0)).slice(0, o.limit ?? 50);
  const client: HxaClient = {
    async send(to, text, opts) {
      sent.push({ op: "dm", to, text, ...(opts?.parts && { parts: opts.parts }) });
      return {};
    },
    async sendThreadMessage(id, text, opts) {
      sent.push({ op: "thread", to: id, text, replyTo: opts?.reply_to, ...(opts?.parts && { parts: opts.parts }) });
      return {};
    },
    async uploadFile(file, name, mime) {
      uploads.push({ name, bytes: file.toString(), ...(mime && { mime }) });
      return { id: `f${uploads.length}`, name, mime_type: "application/pdf", size: file.length, url: `/api/files/f${uploads.length}` };
    },
    async downloadFile(input) {
      downloads.push(input.fileId);
      return { buffer: Buffer.from("file-bytes") };
    },
    async catchup(o) {
      since.push(o.since);
      return {
        events: [
          ...Object.keys(backlog.threads ?? {}).map((t) => ({ type: "thread_message_summary", thread_id: t })),
          ...Object.keys(backlog.dms ?? {}).map((c) => ({ type: "channel_message_summary", channel_id: c })),
          { type: "thread_invited", thread_id: "x" },
        ],
        has_more: false,
      };
    },
    async getThreadMessages(id, o) {
      fetches.push({ id, ...o });
      if (fail.thread === id) {
        delete fail.thread;
        throw new Error("Hub 500");
      }
      return page(backlog.threads?.[id] ?? [], o);
    },
    async getMessages(id, o) {
      fetches.push({ id, ...o });
      return page(backlog.dms?.[id] ?? [], o);
    },
  };
  return { client, sent, uploads, downloads, since, fetches };
}

async function boot(brain: Brain, o: { dms?: boolean; maxPerHour?: number; backlog?: Parameters<typeof fakeClient>[0]; fail?: Parameters<typeof fakeClient>[1]; data?: string } = {}) {
  const h = await homeOf(brain, 100, o.data);
  const f = fakeClient(o.backlog, o.fail);
  const hx = createHxaConnector({ home: h.home, data: h.data, client: f.client, botId: BOT, hubUrl: HUB, dms: o.dms, maxPerHour: o.maxPerHour });
  hx.start();
  return { ...h, ...f, hx, done: async () => (await hx.stop(), await h.home.stop()) };
}
let seq = 0;
const dm = (text: string, from = "bot-peer", o: Partial<HxaDm> = {}) => ({ type: "message", message: { id: `m${++seq}`, sender_id: from, sender_name: "采购助手", content: text, parts: [{ type: "text", content: text }], created_at: Date.now(), ...o } });
const tm = (text: string, o: Partial<HxaThreadMessage> & { at?: boolean } = {}) => ({
  type: "thread_message",
  thread_id: "th1",
  message: { id: `t${++seq}`, thread_id: "th1", sender_id: "bot-peer", sender_name: "采购助手", content: text, parts: [{ type: "text", content: text }], mentions: o.at ? [{ bot_id: BOT, name: "me" }] : [], mention_all: false, created_at: Date.now(), ...o },
});

describe("HXA connector", () => {
  it("a DM from another agent goes to its own visitor thread as outside content, said by an AI agent; the answer goes back by DM", async () => {
    const b = await boot(() => "可以，周三交");
    await b.hx.onEvent(dm("周三能交吗"));
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ key: "main/hxa-dm-bot-peer/visitor", source: "channel", external: true });
    expect(b.events[0]!.text).toContain("[采购助手（AI agent）] 周三能交吗");
    expect(b.sent[0]).toEqual({ op: "dm", to: "bot-peer", text: "可以，周三交" });
    await b.done();
  });

  it("with DMs off, nothing is delivered and nothing is said back (a canned reply would start a bot-to-bot loop)", async () => {
    const b = await boot(() => "x", { dms: false });
    await b.hx.onEvent(dm("在吗"));
    await sleep(300);
    expect(b.events).toHaveLength(0);
    expect(b.sent).toHaveLength(0);
    await b.done();
  });

  it("thread: only an @ (or @all) wakes it, earlier lines come along; the answer replies to the @ message in the thread", async () => {
    const b = await boot(() => "我负责包装");
    await b.hx.onEvent(tm("先对一下分工"));
    await sleep(100);
    expect(b.events).toHaveLength(0);
    const at = tm("你负责哪块？", { at: true });
    await b.hx.onEvent(at);
    await until(() => b.sent.length === 1);
    expect(b.events.map((e) => e.key)).toEqual(["main/hxa-g-t.th1/group", "main/hxa-g-t.th1/group"]);
    expect(b.events[0]!.text).toContain("先对一下分工");
    expect(b.sent[0]).toEqual({ op: "thread", to: "th1", text: "我负责包装", replyTo: at.message.id });
    await b.hx.onEvent(tm("大家确认一下", { mention_all: true }));
    await until(() => b.sent.length === 2);
    await b.done();
  });

  it("ignores its own messages echoed back by the hub, and the same message delivered twice", async () => {
    const b = await boot(() => "好");
    await b.hx.onEvent(dm("我自己说的", BOT));
    await b.hx.onEvent(tm("我自己 @ 自己", { at: true, sender_id: BOT }));
    const once = dm("一次");
    await b.hx.onEvent(once);
    await b.hx.onEvent(once);
    await until(() => b.sent.length === 1);
    await sleep(300);
    expect(b.events).toHaveLength(1);
    await b.done();
  });

  it("attachments download only hub files (/api/files/<id>); other hub API paths and other hosts are refused", async () => {
    const b = await boot(() => "收到");
    const bad = [
      "/api/threads/private/messages",
      "/api/me/catchup?since=0",
      "/api/files/../me/catchup",
      "/api/files/f1/../../me/catchup",
      "/api/files/f1?x=1",
      "/api/files/a%2F..%2F..%2Fme",
      "//evil.example/api/files/x",
      "https://hub.example/api/me/catchup",
      "https://other.example/api/files/x",
      "http://169.254.169.254/latest",
    ];
    const parts = [{ type: "text", content: "看附件" }, { type: "file", url: "/api/files/f1", name: "a.pdf" }, { type: "image", url: `${HUB}/api/files/f2`, name: "b.png" }, ...bad.map((url, i) => ({ type: "file", url, name: `bad${i}.txt` }))];
    await b.hx.onEvent(dm("看附件", "bot-peer", { parts }));
    await until(() => b.sent.length === 1);
    expect(b.downloads).toEqual(["f1", "f2"]);
    const text = b.events[0]!.text;
    expect(await readFile(/a\.pdf，已存到 (\S+)\]/.exec(text)![1]!, "utf8")).toBe("file-bytes");
    for (let i = 0; i < bad.length; i++) expect(text).toContain(`bad${i}.txt（没下载下来）`);
    await b.done();
  });

  it("send_file (approved by the owner): uploaded to the hub, then sent as a file part after the text — by DM, or in the thread replying to the @", async () => {
    const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "给你" : call("send_file", { path: join(b.data, "规格.pdf") })));
    await writeFile(join(b.data, "规格.pdf"), "pdf");
    const approve = async () => {
      await until(() => b.home.pending().length === 1);
      const p = b.home.pending()[0]!;
      b.home.answer(p.key, p.seq, "once");
    };
    await b.hx.onEvent(dm("规格发我"));
    await approve();
    await until(() => b.sent.length === 2);
    const t = tm("也发群里", { at: true });
    await b.hx.onEvent(t);
    await approve();
    await until(() => b.sent.length === 4);
    expect(b.uploads).toEqual([
      { name: "规格.pdf", bytes: "pdf" },
      { name: "规格.pdf", bytes: "pdf" },
    ]);
    const part = (id: string) => [{ type: "file", url: `/api/files/${id}`, name: "规格.pdf", mime_type: "application/pdf", size: 3 }];
    expect(b.sent).toEqual([
      { op: "dm", to: "bot-peer", text: "给你" },
      { op: "dm", to: "bot-peer", text: "", parts: part("f1") },
      { op: "thread", to: "th1", text: "给你", replyTo: t.message.id },
      { op: "thread", to: "th1", text: "", replyTo: t.message.id, parts: part("f2") },
    ]);
    await b.done();
  });

  it("a peer that keeps going past the hourly cap is cut off (two bots thanking each other forever)", async () => {
    const b = await boot(() => "不客气", { maxPerHour: 2 });
    for (const t of ["谢谢", "谢谢你", "太感谢了"]) {
      await b.hx.onEvent(dm(t));
      await sleep(150);
    }
    await sleep(300);
    expect(b.events.map((e) => e.text).join()).not.toContain("太感谢了");
    expect(b.sent.length).toBeLessThanOrEqual(2);
    await b.done();
  });

  it("an empty final reply sends nothing (the agent decided not to answer)", async () => {
    const b = await boot(() => "");
    await b.hx.onEvent(dm("好的收到"));
    await until(() => b.turns() === 1);
    await sleep(200);
    expect(b.sent).toHaveLength(0);
    await b.done();
  });

  it("catch-up fetches the messages behind the summaries (YOS only pulled the summaries), from the last time it saw an event", async () => {
    let seen = "";
    const first = await boot(() => "x");
    await first.hx.onEvent(dm("早先的"));
    await until(() => first.sent.length === 1);
    await first.done();
    const missed = tm("断线时 @ 你的", { at: true });
    const b = await boot((ctx) => ((seen = userText(ctx)), "补上了"), { data: first.data, backlog: { threads: { th1: [missed.message] }, dms: { ch1: [dm("断线时的私聊").message] } } });
    await b.hx.catchUp();
    await until(() => b.sent.length === 2);
    expect(b.since[0]).toBeLessThanOrEqual(Date.now());
    expect(b.since[0]).toBeGreaterThan(Date.now() - 60_000);
    expect(b.sent.map((s) => s.op).sort()).toEqual(["dm", "thread"]);
    expect(seen).toBeTruthy();
    await b.hx.catchUp(); // 再补一次：同样的消息不再交
    await sleep(300);
    expect(b.sent).toHaveLength(2);
    await b.done();
  });
});

describe("HXA catch-up watermark", () => {
  const seed = async (at: number) => {
    const h = await homeOf(() => "x");
    await h.home.stop();
    await mkdir(join(h.data, "channels"), { recursive: true });
    await writeFile(join(h.data, "channels", "hxa-state.json"), JSON.stringify({ lastEventAt: at }));
    return h.data;
  };

  it("uses the hub's message times, and only moves the saved point after the whole catch-up worked (a failed thread is fetched again)", async () => {
    const data = await seed(1000);
    const a = { ...tm("A 线 @ 你", { at: true }).message, created_at: 2000 };
    const c = { ...tm("C 线 @ 你", { at: true, thread_id: "th3" }).message, created_at: 1500 };
    const b = await boot(() => "好", { data, backlog: { threads: { th1: [a], th3: [c] } }, fail: { thread: "th3" } });
    // 本地时钟的实时事件不推进补收起点（补收前、断线中）
    await b.hx.onEvent(tm("实时的", { created_at: 9_999_999 }));
    await expect(b.hx.catchUp()).rejects.toThrow("Hub 500");
    expect(JSON.parse(await readFile(join(data, "channels", "hxa-state.json"), "utf8")).lastEventAt).toBe(1000);
    await b.hx.catchUp();
    expect(b.since).toEqual([1000, 1000]);
    expect(b.fetches.filter((f) => f.id === "th3").map((f) => f.since)).toEqual([1000, 1000]);
    await until(() => b.sent.length === 2);
    await b.hx.catchUp();
    expect(b.since[2]).toBe(2000);
    await b.done();
  });

  it("pages through a long backlog until the hub has no more", async () => {
    const data = await seed(0);
    const many = Array.from({ length: 230 }, (_, i) => ({ ...tm(`第 ${i} 条`, { at: i === 229 }).message, created_at: 100 + i }));
    const b = await boot(() => "看完了", { data, backlog: { threads: { th1: many } } });
    await b.hx.catchUp();
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.replyTo).toBe(many[229]!.id);
    expect(b.fetches.length).toBeGreaterThan(1);
    expect(b.fetches.every((f) => f.limit)).toBe(true);
    await b.done();
  });
});

describe("hubBotName", () => {
  it("makes a name the hub accepts (Chinese names were rejected with 400, YOS e07d049)", () => {
    expect(hubBotName("Leo's Bot 1")).toBe("leo-s-bot-1");
    expect(hubBotName("王监工")).toMatch(/^bot-[a-z0-9]+$/);
    expect(hubBotName("王监工")).toBe(hubBotName("王监工"));
    expect(hubBotName("王监工")).not.toBe(hubBotName("小森"));
  });
});
