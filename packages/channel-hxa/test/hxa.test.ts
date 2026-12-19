import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createHxaConnector, hubBotName, type HxaClient, type HxaDm, type HxaThreadMessage } from "../src/index.ts";
import { homeOf, sleep, until, userText, type Brain } from "./helpers.ts";

const BOT = "bot-me";
const HUB = "https://hub.example";

function fakeClient(backlog: { threads?: Record<string, HxaThreadMessage[]>; dms?: Record<string, HxaDm[]> } = {}) {
  const sent: { op: string; to: string; text?: string; replyTo?: string }[] = [];
  const downloads: string[] = [];
  const since: number[] = [];
  const client: HxaClient = {
    async send(to, text) {
      sent.push({ op: "dm", to, text });
      return {};
    },
    async sendThreadMessage(id, text, opts) {
      sent.push({ op: "thread", to: id, text, replyTo: opts?.reply_to });
      return {};
    },
    async downloadFile({ url }) {
      downloads.push(url);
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
    async getThreadMessages(id) {
      return backlog.threads?.[id] ?? [];
    },
    async getMessages(id) {
      return backlog.dms?.[id] ?? [];
    },
  };
  return { client, sent, downloads, since };
}

async function boot(brain: Brain, o: { dms?: boolean; maxPerHour?: number; backlog?: Parameters<typeof fakeClient>[0]; data?: string } = {}) {
  const h = await homeOf(brain, 100, o.data);
  const f = fakeClient(o.backlog);
  const hx = createHxaConnector({ home: h.home, data: h.data, client: f.client, botId: BOT, hubUrl: HUB, dms: o.dms, maxPerHour: o.maxPerHour });
  hx.start();
  return { ...h, ...f, hx, done: async () => (await hx.stop(), await h.home.stop()) };
}
let seq = 0;
const dm = (text: string, from = "bot-peer", o: Partial<HxaDm> = {}) => ({ type: "message", message: { id: `m${++seq}`, sender_id: from, sender_name: "采购助手", content: text, parts: [{ type: "text", content: text }], ...o } });
const tm = (text: string, o: Partial<HxaThreadMessage> & { at?: boolean } = {}) => ({
  type: "thread_message",
  thread_id: "th1",
  message: { id: `t${++seq}`, thread_id: "th1", sender_id: "bot-peer", sender_name: "采购助手", content: text, parts: [{ type: "text", content: text }], mentions: o.at ? [{ bot_id: BOT, name: "me" }] : [], mention_all: false, ...o },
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

  it("attachments download only from the hub itself; another host is refused", async () => {
    const b = await boot(() => "收到");
    await b.hx.onEvent(dm("看附件", "bot-peer", { parts: [{ type: "text", content: "看附件" }, { type: "file", url: "/api/files/f1", name: "a.pdf" }, { type: "image", url: "http://169.254.169.254/latest", name: "x.png" }] }));
    await until(() => b.sent.length === 1);
    expect(b.downloads).toEqual(["/api/files/f1"]);
    const text = b.events[0]!.text;
    expect(await readFile(/a\.pdf，已存到 (\S+)\]/.exec(text)![1]!, "utf8")).toBe("file-bytes");
    expect(text).toContain("x.png（没下载下来）");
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

describe("hubBotName", () => {
  it("makes a name the hub accepts (Chinese names were rejected with 400, YOS e07d049)", () => {
    expect(hubBotName("Leo's Bot 1")).toBe("leo-s-bot-1");
    expect(hubBotName("王监工")).toMatch(/^bot-[a-z0-9]+$/);
    expect(hubBotName("王监工")).toBe(hubBotName("王监工"));
    expect(hubBotName("王监工")).not.toBe(hubBotName("小森"));
  });
});
