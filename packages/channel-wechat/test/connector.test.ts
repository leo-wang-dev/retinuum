import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { createWechatConnector, pollUpdates, saveSession, loadSession, WechatError, WechatFileError, type WechatApi } from "../src/index.ts";

const OWNER = "owner@im.wechat";
const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
const llmOf = (brain: (ctx: Context) => string | AssistantMessage | Promise<string | AssistantMessage>): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx) {
    const r = await brain(ctx);
    return typeof r === "string" ? fauxAssistantMessage(r) : r;
  },
});
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastUser = (ctx: Context) => JSON.stringify(ctx.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

type Sent = { to: string; text: string; ctx?: string };
/** 假微信：记下发出去的；platformQuota 模拟平台的额度（每收到对方一条消息放行这么多条），fail 可以指定某次发送怎么失败。 */
function fakeApi(o: { platformQuota?: number } = {}) {
  const sent: Sent[] = [];
  const attempts: Sent[] = [];
  const typing: string[] = [];
  const room = new Map<string, number>();
  let fail: ((s: Sent) => Error | undefined) | undefined;
  async function deliver(s: Sent) {
    attempts.push(s);
    const e = fail?.(s);
    if (e) throw e;
    if (o.platformQuota !== undefined) {
      const r = room.get(s.to) ?? 0;
      if (r <= 0) throw new WechatError("微信 /ilink/bot/sendmessage 出错：-2 prepare failed", -2);
      room.set(s.to, r - 1);
    }
    sent.push(s);
  }
  const api: WechatApi = {
    async getUpdates() {
      return { msgs: [] };
    },
    async sendText(to, text, ctx) {
      await deliver({ to, text, ctx });
    },
    /** 文件记成 FILE:<文件名>，和文字一样吃平台额度、一样能被 failWith 拦下。 */
    async sendFile(to, path, ctx) {
      if (!existsSync(path)) throw new WechatFileError("读不了这个文件");
      await deliver({ to, text: `FILE:${basename(path)}`, ctx });
    },
    async typingTicket() {
      return "tk";
    },
    async sendTyping(to, _t, on) {
      typing.push(`${to}:${on ? "on" : "off"}`);
    },
    async download(media, dest) {
      if (media.param === "bad") throw new Error("404");
      await writeFile(dest, "bytes");
    },
    async notifyStart() {},
    async notifyStop() {},
  };
  return {
    api,
    sent,
    attempts,
    typing,
    /** 平台收到这个人一条消息：额度重置。 */
    userSpoke: (u: string) => room.set(u, o.platformQuota ?? 0),
    failWith: (f: typeof fail) => (fail = f),
  };
}

let seq = 0;
const wx = (o: { from?: string; text?: string; id?: number; ctx?: string; seq?: number; items?: object[]; type?: number }) => ({
  message_id: o.id ?? ++seq + 1000,
  seq: o.seq ?? seq,
  from_user_id: o.from ?? OWNER,
  message_type: o.type ?? 1,
  message_state: 2,
  context_token: o.ctx ?? `ctx-${seq}`,
  item_list: o.items ?? [{ type: 1, text_item: { text: o.text ?? "" } }],
});

async function boot(brain: (ctx: Context) => string | AssistantMessage | Promise<string | AssistantMessage>, opts: { platformQuota?: number; quota?: number; allowVisitors?: boolean; data?: string } = {}) {
  const data = opts.data ?? (await mkdtemp(join(tmpdir(), "rt-wechat-")));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
  const fake = fakeApi({ platformQuota: opts.platformQuota });
  const events: { key: string; source: string; external: boolean; text: string }[] = [];
  home.subscribe((e) => {
    if (e.type === "event" && e.event.type === "inbox/received") events.push({ key: `${e.key.persona}/${e.key.thread}/${e.key.trust.kind}`, source: e.event.source, external: e.event.external, text: e.event.text });
  });
  const logs: string[] = [];
  const wc = createWechatConnector({ home, data, api: fake.api, ownerId: OWNER, quota: opts.quota, allowVisitors: opts.allowVisitors, log: (s) => logs.push(s) });
  wc.start();
  /** 对方发一条：平台那边额度重置，然后交给连接器。 */
  const say = async (m: ReturnType<typeof wx>) => {
    fake.userSpoke(m.from_user_id);
    await wc.onMessage(m);
  };
  return { home, wc, ...fake, events, logs, data, say, done: async () => (await wc.stop(), await home.stop()) };
}

describe("wechat connector", () => {
  it("an owner DM goes to main's owner chat; the answer goes back with that message's context token; typing shows meanwhile", async () => {
    const b = await boot(() => "明天晴");
    await b.say(wx({ text: "明天天气？", ctx: "ctx-A" }));
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ key: "main/owner-dm/owner", source: "owner", external: false, text: "明天天气？" });
    expect(b.sent[0]).toEqual({ to: OWNER, text: "明天晴", ctx: "ctx-A" });
    expect(b.typing).toEqual([`${OWNER}:on`, `${OWNER}:off`]);
    await b.done();
  });

  it("ignores its own messages; the same message delivered twice runs once", async () => {
    const b = await boot(() => "好");
    await b.say(wx({ text: "我自己发的", type: 2 }));
    const m = wx({ text: "一次" });
    await b.say(m);
    await b.say(m);
    await until(() => b.sent.length === 1);
    await wait(300);
    expect(b.events.map((e) => e.text)).toEqual(["一次"]);
    expect(b.sent).toHaveLength(1);
    await b.done();
  });

  it("a stranger gets a short answer by default; with allowVisitors they get their own outside-content thread", async () => {
    const b = await boot(() => "你好");
    await b.say(wx({ from: "zs@im.wechat", text: "你是谁" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]).toMatchObject({ to: "zs@im.wechat" });
    expect(b.sent[0]!.text).toContain("只服务我的主人");
    expect(b.events).toHaveLength(0);
    await b.done();
    const v = await boot(() => "你好", { allowVisitors: true });
    await v.say(wx({ from: "zs@im.wechat", text: "你是谁" }));
    await until(() => v.sent.length === 1);
    expect(v.events[0]).toMatchObject({ key: "main/wechat-dm-zs@im.wechat/visitor", source: "channel", external: true });
    await v.done();
  });

  it("a long answer never goes past the quota: 10 messages, the last says how many are left; the rest comes after the next message", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `第${i + 1}段` + "字".repeat(3890)).join("\n");
    const b = await boot((ctx) => (lastUser(ctx).includes("继续") ? "好" : long), { platformQuota: 10 });
    const first = wx({ text: "写长文" });
    await b.say(first);
    await until(() => b.sent.length === 10);
    await wait(200);
    expect(b.attempts).toHaveLength(10); // 一次都没撞到平台的 -2
    expect(b.sent[9]!.text).toContain("后面还有 2 段");
    expect(b.sent[0]!.text.startsWith("第1段")).toBe(true);
    // 平台把原来那条又推一次：不算对方又说话了，不补发（否则撞 -2）
    await b.wc.onMessage(first);
    await wait(200);
    expect(b.attempts).toHaveLength(10);
    await b.say(wx({ text: "继续" }));
    await until(() => b.sent.length === 13);
    expect(b.sent.slice(10).map((s) => s.text.slice(0, 4))).toEqual(["第11段", "第12段", "好"]);
    await b.done();
  });

  it("a -2 refusal is never retried in a loop: the unsent rest waits for the user's next message and is sent once, without repeating what got through (YOS 12-10)", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("在吗") ? "在" : `段一${"x".repeat(3850)}\n段二${"y".repeat(3850)}\n段三${"z".repeat(3850)}`), { platformQuota: 10 });
    let refuse = 0;
    b.failWith((s) => (s.text.startsWith("段二") && refuse++ === 0 ? new WechatError("-2 prepare failed", -2) : undefined));
    await b.say(wx({ text: "发三段" }));
    await until(() => b.attempts.length === 2);
    await wait(500);
    expect(b.attempts.map((s) => s.text.slice(0, 2))).toEqual(["段一", "段二"]); // 被拒后不重试、也不接着发第三段
    await b.say(wx({ text: "在吗" }));
    await until(() => b.sent.length === 4);
    expect(b.sent.map((s) => s.text.slice(0, 2))).toEqual(["段一", "段二", "段三", "在"]);
    await b.done();
  });

  it("an unsent part that keeps being refused is dropped after 3 more tries", async () => {
    const b = await boot(() => "收到");
    b.failWith((s) => (s.text === "收到" ? new WechatError("-2", -2) : undefined));
    const refused = () => b.logs.filter((l) => l.includes("下一条消息再发")).length;
    for (const [i, t] of ["一", "二", "三", "四", "五"].entries()) {
      await b.say(wx({ text: t }));
      await until(() => refused() === i + 1); // 补发被拒一次（第一条：自己的回复被拒）；这条的回复排在欠着的后面，不发
    }
    await wait(200);
    // 每条消息只碰一次平台（补发撞 -2 就停），欠着的最多补 3 次
    expect(b.logs.some((l) => l.includes("试了 3 次没发出去"))).toBe(true);
    expect(b.attempts).toHaveLength(5);
    await b.done();
  });

  it("owed parts go out in their original order: quota 4, 6 parts, -2 on the third → next message sends PART0..5 in order", async () => {
    const six = Array.from({ length: 6 }, (_, i) => `PART${i}` + "x".repeat(3850)).join("\n");
    const b = await boot((ctx) => (lastUser(ctx).includes("继续") ? "好" : six), { platformQuota: 10, quota: 4 });
    let refuse = 0;
    b.failWith((s) => (s.text.startsWith("PART2") && refuse++ === 0 ? new WechatError("-2", -2) : undefined));
    await b.say(wx({ text: "写长文" }));
    await until(() => b.attempts.length === 3);
    await wait(300);
    await b.say(wx({ text: "继续" }));
    await until(() => b.sent.length === 6);
    expect(b.sent.map((s) => s.text.slice(0, 5))).toEqual(["PART0", "PART1", "PART2", "PART3", "PART4", "PART5"]); // 补发用完 4 条额度，「好」再等下一条
    await b.done();
  });

  it("a network error mid-reply: the failed part and the rest wait for the next message (not retried in place); a channel restart doesn't resend the reply — the connector's queue owns it, so nothing goes out twice", async () => {
    const three = `段一${"x".repeat(3850)}\n段二${"y".repeat(3850)}\n段三${"z".repeat(3850)}`;
    const b = await boot((ctx) => (lastUser(ctx).includes("在吗") ? "在" : three), { platformQuota: 10 });
    b.failWith((s) => (s.text.startsWith("段二") ? new Error("fetch failed") : undefined));
    await b.say(wx({ text: "发三段" }));
    await until(() => b.attempts.length === 2);
    await wait(300);
    expect(b.attempts.map((s) => s.text.slice(0, 2))).toEqual(["段一", "段二"]);
    await b.done();
    // 重启：公共层把这一轮记成发过了（连接器接手），不再从头发
    const again = await boot((ctx) => (lastUser(ctx).includes("在吗") ? "在" : three), { platformQuota: 10, data: b.data });
    await wait(300);
    expect(again.attempts).toHaveLength(0);
    await again.say(wx({ text: "在吗" }));
    await until(() => again.sent.length === 3);
    await wait(200);
    expect(again.sent.map((s) => s.text.slice(0, 2))).toEqual(["段二", "段三", "在"]);
    await again.done();
  });

  it("a -2 refusal is not resent by a channel restart either; it goes out once with the next message", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("在吗") ? "在" : "回一"), { platformQuota: 10 });
    b.failWith((s) => (s.text === "回一" ? new WechatError("-2", -2) : undefined));
    await b.say(wx({ text: "一" }));
    await until(() => b.attempts.length === 1);
    await wait(300);
    await b.done();
    const again = await boot((ctx) => (lastUser(ctx).includes("在吗") ? "在" : "回一"), { platformQuota: 10, data: b.data });
    await wait(300);
    expect(again.attempts).toHaveLength(0);
    await again.say(wx({ text: "在吗" }));
    await until(() => again.sent.length === 2);
    await wait(200);
    expect(again.sent.map((s) => s.text)).toEqual(["回一", "在"]);
    await again.done();
  });

  it("while parts are owed, a new reply queues behind them instead of overtaking", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("到点") ? "提醒" : "回一"), { platformQuota: 10 });
    let fail = true;
    b.failWith((s) => (s.text === "回一" && fail ? new Error("fetch failed") : undefined));
    await b.say(wx({ text: "一" }));
    await until(() => b.attempts.length === 1);
    await wait(200);
    fail = false;
    await b.home.send(b.home.ownerDm("main"), "定时任务到点", { source: "schedule" });
    await wait(500);
    expect(b.sent).toHaveLength(0);
    await b.say(wx({ text: "在吗" }));
    await until(() => b.sent.length === 3);
    expect(b.sent.map((s) => s.text)).toEqual(["回一", "提醒", "回一"]);
    await b.done();
  });

  it("a schedule result is pushed to the owner with the owner's last context token; if WeChat refuses it, it comes with the owner's next message", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("到点") ? "该交周报了" : "好"), { platformQuota: 10 });
    await b.say(wx({ text: "你好", ctx: "ctx-owner" }));
    await until(() => b.sent.length === 1);
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => b.sent.length === 2);
    expect(b.sent[1]).toEqual({ to: OWNER, text: "该交周报了", ctx: "ctx-owner" });
    // 平台不放行主动消息时：记下来，不重试
    let refuse = true;
    b.failWith((s) => (s.text === "该交周报了" && refuse ? new WechatError("-2", -2) : undefined));
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => b.attempts.length === 3);
    await wait(300);
    expect(b.attempts).toHaveLength(3);
    refuse = false;
    await b.say(wx({ text: "在" }));
    await until(() => b.sent.length === 4);
    expect(b.sent.map((s) => s.text)).toEqual(["好", "该交周报了", "该交周报了", "好"]);
    await b.done();
  });

  it("send_file: the file goes out after the reply text, with the same context token", async () => {
    let f = "";
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "周报在这" : call("send_file", { path: f })), { platformQuota: 10 });
    f = join(b.data, "周报.pdf");
    await writeFile(f, "pdf");
    await b.say(wx({ text: "把周报发我", ctx: "ctx-1" }));
    await until(() => b.sent.length === 2);
    expect(b.sent).toEqual([
      { to: OWNER, text: "周报在这", ctx: "ctx-1" },
      { to: OWNER, text: "FILE:周报.pdf", ctx: "ctx-1" },
    ]);
    await b.done();
  });

  it("files count against the quota: the ones that don't fit wait for the next message, keep their order, and a restart doesn't send anything twice", async () => {
    let f = "";
    const b = await boot((ctx) => {
      if (lastUser(ctx).includes("在吗")) return "在";
      return ctx.messages.filter((m) => m.role === "toolResult").length >= 2 ? "两个文件" : call("send_file", { path: join(f, `${ctx.messages.filter((m) => m.role === "toolResult").length + 1}.txt`) });
    }, { platformQuota: 10, quota: 2 });
    f = b.data;
    await writeFile(join(f, "1.txt"), "a");
    await writeFile(join(f, "2.txt"), "b");
    await b.say(wx({ text: "发两个文件" }));
    await until(() => b.sent.length === 2);
    await wait(300);
    expect(b.attempts.map((s) => s.text)).toEqual(["两个文件", "FILE:1.txt"]); // 额度 2：第二个文件不碰平台
    await b.done();
    const again = await boot((ctx) => (lastUser(ctx).includes("在吗") ? "在" : "?"), { platformQuota: 10, quota: 2, data: b.data });
    await wait(300);
    expect(again.attempts).toHaveLength(0);
    await again.say(wx({ text: "在吗" }));
    await until(() => again.sent.length === 2);
    await wait(200);
    expect(again.sent.map((s) => s.text)).toEqual(["FILE:2.txt", "在"]);
    await again.done();
  });

  it("a file whose upload fails (network) waits for the next message and goes out once then; one that is gone by then becomes a short note and the queue moves on", async () => {
    let f = "";
    const b = await boot((ctx) => {
      if (lastUser(ctx).includes("在吗")) return "在";
      const n = ctx.messages.filter((m) => m.role === "toolResult").length;
      return n >= 2 ? "发了" : call("send_file", { path: join(f, n === 0 ? "a.txt" : "b.txt") });
    }, { platformQuota: 10 });
    f = b.data;
    await writeFile(join(f, "a.txt"), "a");
    await writeFile(join(f, "b.txt"), "b");
    let down = true;
    b.failWith((s) => (s.text === "FILE:a.txt" && down ? new Error("fetch failed") : undefined));
    await b.say(wx({ text: "发文件" }));
    await until(() => b.attempts.length === 2);
    await wait(300);
    expect(b.attempts.map((s) => s.text)).toEqual(["发了", "FILE:a.txt"]); // 不原地重试，b 也排在后面
    down = false;
    await rm(join(f, "b.txt"));
    await b.say(wx({ text: "在吗" }));
    await until(() => b.sent.length === 4);
    await wait(200);
    expect(b.sent.map((s) => s.text)).toEqual(["发了", "FILE:a.txt", "（文件 b.txt 没发出去：读不了这个文件）", "在"]);
    expect(b.sent[2]!.text).not.toContain(b.data);
    await b.done();
  });

  it("approvals are text in the owner's chat and answered with `y N`", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "y.txt")}` }) : "跑完了";
    }, { allowVisitors: true });
    data = b.data;
    await b.say(wx({ from: "zs@im.wechat", text: "跑个命令" }));
    await until(() => b.home.pending().length === 1);
    await until(() => b.sent.some((s) => s.to === OWNER && s.text.includes("y 1")));
    await b.say(wx({ text: "y 1" }));
    await until(() => b.home.pending().length === 0);
    expect(b.sent.some((s) => s.to === OWNER && s.text === "已允许这一次")).toBe(true);
    expect(b.events.some((e) => e.text === "y 1")).toBe(false);
    await until(() => b.sent.some((s) => s.to === "zs@im.wechat" && s.text === "跑完了"));
    await b.done();
  });

  it("attachments are downloaded into the thread's work dir; a failed one says so; a quote goes in separately as outside content", async () => {
    const b = await boot(() => "看到了");
    await b.say(wx({ items: [{ type: 2, image_item: { media: { encrypt_query_param: "ok" } } }] }));
    await until(() => b.events.length === 1);
    const path = /已存到 (\S+)\]/.exec(b.events[0]!.text)![1]!;
    expect(path.startsWith(join(b.data, "work", "main", "owner-dm", "files"))).toBe(true);
    expect(await readFile(path, "utf8")).toBe("bytes");
    await b.say(wx({ items: [{ type: 4, file_item: { file_name: "a.pdf", media: { encrypt_query_param: "bad", aes_key: "k" } } }] }));
    await until(() => b.events.length === 2);
    expect(b.events[1]!.text).toContain("没下载下来");
    await b.say(wx({ items: [{ type: 1, text_item: { text: "改到周三" }, ref_msg: { message_item: { type: 1, text_item: { text: "下周二开会" } } } }] }));
    await until(() => b.events.length === 4);
    expect(b.events[2]).toMatchObject({ source: "channel", external: true });
    expect(b.events[2]!.text).toContain("下周二开会");
    expect(b.events[3]).toMatchObject({ source: "owner", text: "改到周三" });
    await b.done();
  });

  it("one person's messages are handled in order, even when the first one is slow (YOS 2f63894)", async () => {
    const b = await boot(() => "好");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = b.api.download;
    b.api.download = async (m, d) => (await gate, orig(m, d));
    const first = b.say(wx({ items: [{ type: 2, image_item: { media: { encrypt_query_param: "ok" } } }] }));
    const second = b.say(wx({ text: "第二条" }));
    await wait(100);
    expect(b.events).toHaveLength(0);
    release();
    await Promise.all([first, second]);
    await until(() => b.events.length === 2);
    expect(b.events[1]!.text).toBe("第二条");
    await b.done();
  });

  it("context tokens survive a restart (file is 0600); a late older batch doesn't overwrite a newer token", async () => {
    const b = await boot(() => "好");
    await b.say(wx({ text: "新", ctx: "ctx-new", seq: 50 }));
    await until(() => b.sent.length === 1);
    await b.say(wx({ text: "旧", ctx: "ctx-old", seq: 10 }));
    await until(() => b.sent.length === 2);
    expect(b.sent[1]!.ctx).toBe("ctx-new");
    await b.done();
    const file = join(b.data, "channels", "wechat", "state.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const again = await boot((ctx) => (lastUser(ctx).includes("到点") ? "提醒" : "好"), { data: b.data });
    await again.home.send(again.home.ownerDm("main"), "定时任务到点", { source: "schedule" });
    await until(() => again.sent.length === 1);
    expect(again.sent[0]).toMatchObject({ text: "提醒", ctx: "ctx-new" });
    await again.done();
  });

  it("group messages are ignored (the protocol has no way to reply into a group)", async () => {
    const b = await boot(() => "好");
    await b.say({ ...wx({ text: "群里的" }), group_id: "g1" } as any);
    await wait(200);
    expect(b.events).toHaveLength(0);
    expect(b.attempts).toHaveLength(0);
    await b.done();
  });
});

describe("poll + session", () => {
  it("passes messages on, stores the cursor after the batch is handled, and pauses on -14 instead of spinning", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-wechat-"));
    const cursors: string[] = [];
    const sleeps: number[] = [];
    const ctl = new AbortController();
    let n = 0;
    const api = {
      async getUpdates(c: string) {
        cursors.push(c);
        n++;
        if (n === 1) return { msgs: [{ message_id: 1 }, { message_id: 2 }], cursor: "c1" };
        if (n === 2) throw new WechatError("-14", -14);
        if (n === 3) throw new Error("fetch failed");
        ctl.abort();
        return { msgs: [], cursor: "c1" };
      },
    } as unknown as WechatApi;
    const got: number[] = [];
    const file = join(data, "channels", "wechat", "cursor.json");
    const cursorBeforeDone: boolean[] = [];
    const onMessage = async (m: any) => {
      await wait(30);
      cursorBeforeDone.push(existsSync(file)); // 这一批还没处理完时游标不能先记（重启会丢消息）
      got.push(m.message_id);
    };
    await pollUpdates({ api, data, signal: ctl.signal, onMessage, sleep: async (ms) => void sleeps.push(ms) });
    expect(got).toEqual([1, 2]);
    expect(cursorBeforeDone).toEqual([false, false]);
    expect(cursors).toEqual(["", "c1", "c1", "c1"]);
    expect(sleeps).toEqual([5 * 60_000, 2000]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ cursor: "c1" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("the session is stored 0600; a new login drops the old context tokens and cursor", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-wechat-"));
    const dir = join(data, "channels", "wechat");
    saveSession(data, { token: "t1", baseUrl: "b", botId: "bot", userId: OWNER, savedAt: "x" });
    await writeFile(join(dir, "state.json"), JSON.stringify({ tokens: { [OWNER]: { token: "old" } }, owed: {} }));
    await writeFile(join(dir, "cursor.json"), "{}");
    saveSession(data, { token: "t2", baseUrl: "b", botId: "bot", userId: OWNER, savedAt: "y" });
    expect(loadSession(data)!.token).toBe("t2");
    expect((await stat(join(dir, "session.json"))).mode & 0o777).toBe(0o600);
    await expect(stat(join(dir, "state.json"))).rejects.toThrow();
    await expect(stat(join(dir, "cursor.json"))).rejects.toThrow();
  });
});
