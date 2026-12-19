import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { startHome, type Home } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { CLOSED_NOTE, createWecomConnector, FILES_NOTE, MERGED_NOTE, NO_REPLY_NOTE, WecomError, WORKING_TEXT, type WecomFrame } from "../src/index.ts";

const OWNER = "leo";
const BOT = "aibot_x";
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
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastUser = (ctx: Context) => JSON.stringify(ctx.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

type Req = { cmd: string; body: any; reqId?: string };
/** 假长连接：记下发出去的命令；fail 决定哪条被拒或超时。 */
function fakeSocket(fail: (r: Req) => Error | undefined = () => undefined) {
  const reqs: Req[] = [];
  return {
    reqs,
    socket: {
      async request(cmd: string, body: object, reqId?: string): Promise<WecomFrame> {
        const r = { cmd, body, reqId };
        reqs.push(r);
        const e = fail(r);
        if (e) throw e;
        // 上传：init 给 upload_id，finish 给 media_id
        const res = cmd === "aibot_upload_media_init" ? { upload_id: `up${reqs.length}` } : cmd === "aibot_upload_media_finish" ? { media_id: `mid_${(body as any).upload_id}` } : undefined;
        return { headers: { req_id: reqId ?? "x" }, errcode: 0, ...(res ? { body: res } : {}) };
      },
    },
  };
}
const streams = (reqs: Req[]) => reqs.filter((r) => r.cmd === "aibot_respond_msg").map((r) => ({ req: r.reqId, id: r.body.stream.id, finish: r.body.stream.finish, content: r.body.stream.content }));
const pushes = (reqs: Req[]) => reqs.filter((r) => r.cmd === "aibot_send_msg");

let seq = 0;
const msg = (o: { from: string; group?: string; text?: string; id?: string; req?: string; body?: object }): WecomFrame => ({
  cmd: "aibot_msg_callback",
  headers: { req_id: o.req ?? `req${++seq}` },
  body: { msgid: o.id ?? `m${++seq}`, aibotid: BOT, chattype: o.group ? "group" : "single", ...(o.group ? { chatid: o.group } : {}), from: { userid: o.from }, msgtype: "text", text: { content: o.text ?? "" }, ...o.body },
});

async function boot(brain: (ctx: Context) => string | AssistantMessage | Promise<string | AssistantMessage>, opts: { owner?: string | null; windowMs?: number; fail?: (r: Req) => Error | undefined; fetch?: typeof fetch; data?: string; home?: Home; maxMediaBytes?: number; log?: (s: string) => void } = {}) {
  const data = opts.data ?? (await mkdtemp(join(tmpdir(), "rt-wecom-")));
  const home = opts.home ?? (await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } }));
  const { socket, reqs } = fakeSocket(opts.fail);
  const events: { key: string; source: string; external: boolean; text: string }[] = [];
  home.subscribe((e) => {
    if (e.type === "event" && e.event.type === "inbox/received") events.push({ key: `${e.key.persona}/${e.key.thread}/${e.key.trust.kind}`, source: e.event.source, external: e.event.external, text: e.event.text });
  });
  const wc = createWecomConnector({ home, data, socket, botId: BOT, ownerUserId: opts.owner === null ? undefined : (opts.owner ?? OWNER), replyWindowMs: opts.windowMs, fetch: opts.fetch, maxMediaBytes: opts.maxMediaBytes, log: opts.log });
  wc.start();
  return { home, wc, reqs, events, data, done: async () => (await wc.stop(), await home.stop()) };
}

describe("wecom connector", () => {
  it("owner DM: a 'working' bubble opens on that message's req_id, and the answer finishes the same bubble", async () => {
    const b = await boot(() => "明天晴");
    const f = msg({ from: OWNER, text: "明天天气？" });
    await b.wc.onFrame(f);
    await until(() => streams(b.reqs).some((s) => s.finish));
    expect(b.events[0]).toMatchObject({ key: "main/owner-dm/owner", source: "owner", external: false, text: "明天天气？" });
    const s = streams(b.reqs);
    expect(s).toEqual([
      { req: f.headers.req_id, id: s[0]!.id, finish: false, content: WORKING_TEXT },
      { req: f.headers.req_id, id: s[0]!.id, finish: true, content: "明天晴" },
    ]);
    expect(pushes(b.reqs)).toHaveLength(0);
    await b.done();
  });

  it("a turn longer than the reply window: the bubble is closed before the window ends, the answer is pushed (YOS ff5c1f0 / 7348dd8)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "调研好了：199 元"), { windowMs: 150 });
    await b.wc.onFrame(msg({ from: OWNER, text: "查一下价格" }));
    await until(() => streams(b.reqs).some((s) => s.finish));
    expect(streams(b.reqs).at(-1)).toMatchObject({ finish: true, content: CLOSED_NOTE });
    release();
    await until(() => pushes(b.reqs).length === 1);
    expect(pushes(b.reqs)[0]!.body).toEqual({ chatid: OWNER, chat_type: 1, msgtype: "markdown", markdown: { content: "调研好了：199 元" } });
    expect(streams(b.reqs).filter((s) => s.finish)).toHaveLength(1); // 过期的气泡不再碰
    await b.done();
  });

  it("past the reply window the message's req_id is never used: no bubble, the answer is pushed", async () => {
    const b = await boot(() => "好", { windowMs: 0 });
    await b.wc.onFrame(msg({ from: OWNER, text: "在吗" }));
    await until(() => pushes(b.reqs).length === 1);
    expect(streams(b.reqs)).toHaveLength(0);
    await b.done();
  });

  it("the platform rejects the stream reply → push instead; a timeout (unknown outcome) is not resent", async () => {
    const rejecting = await boot(() => "好", { fail: (r) => (r.cmd === "aibot_respond_msg" && r.body.stream.finish ? new WecomError("expired", 846608) : undefined) });
    await rejecting.wc.onFrame(msg({ from: OWNER, text: "在吗" }));
    await until(() => pushes(rejecting.reqs).length === 1);
    expect(pushes(rejecting.reqs)[0]!.body.markdown.content).toBe("好");
    await rejecting.done();
    const timingOut = await boot(() => "好", { fail: (r) => (r.cmd === "aibot_respond_msg" && r.body.stream.finish ? new Error("10 秒没回执") : undefined) });
    await timingOut.wc.onFrame(msg({ from: OWNER, text: "在吗" }));
    await until(() => streams(timingOut.reqs).some((s) => s.finish));
    await sleep(200);
    expect(pushes(timingOut.reqs)).toHaveLength(0);
    await timingOut.done();
  });

  it("a message that joins a running turn: the answer goes to the latest message, the earlier bubble is closed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    // 第一步卡在模型调用里时第二条进来：下一步并进这一轮
    const b = await boot(async () => (++calls === 1 ? (await gate, call("read", { path: "/nonexistent" })) : "两件都办好了"));
    const first = msg({ from: OWNER, text: "第一件" });
    await b.wc.onFrame(first);
    await until(() => calls === 1);
    const second = msg({ from: OWNER, text: "还有第二件" });
    await b.wc.onFrame(second);
    release();
    await until(() => streams(b.reqs).filter((s) => s.finish).length === 2);
    await sleep(200);
    const done = streams(b.reqs).filter((s) => s.finish);
    expect(done.find((s) => s.req === first.headers.req_id)?.content).toBe(MERGED_NOTE);
    expect(done.find((s) => s.req === second.headers.req_id)?.content).toBe("两件都办好了");
    await b.done();
  });

  it("group @: the group's own thread as outside content; a long answer goes first into the bubble, the rest pushed to the group", async () => {
    const long = "第一段\n".repeat(1600);
    const b = await boot(() => long);
    const f = msg({ from: "zhangsan", group: "wrGroup1", text: "@助理 总结一下" });
    await b.wc.onFrame(f);
    await until(() => pushes(b.reqs).length >= 1);
    expect(b.events[0]).toMatchObject({ key: "main/wecom-g-wrGroup1/group", source: "channel", external: true });
    expect(b.events[0]!.text).toContain("@助理 总结一下");
    const final = streams(b.reqs).find((s) => s.finish)!;
    expect(final.req).toBe(f.headers.req_id);
    expect(Buffer.byteLength(final.content)).toBeLessThanOrEqual(20480);
    expect(pushes(b.reqs)[0]!.body).toMatchObject({ chatid: "wrGroup1", chat_type: 2, msgtype: "markdown" });
    for (const p of pushes(b.reqs)) expect(Buffer.byteLength(p.body.markdown.content)).toBeLessThanOrEqual(20480);
    await b.done();
  });

  it("the same msgid pushed twice (new req_id) runs once; the bot's own messages and bad chat ids are ignored", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "好"));
    const first = msg({ from: OWNER, text: "一次", id: "dup1" });
    await b.wc.onFrame(first);
    await b.wc.onFrame(msg({ from: OWNER, text: "一次", id: "dup1" }));
    await b.wc.onFrame(msg({ from: BOT, text: "我自己" }));
    await b.wc.onFrame(msg({ from: "zs", group: "bad/../id", text: "@助理 hi" }));
    release();
    await until(() => streams(b.reqs).some((s) => s.finish));
    await sleep(300);
    expect(b.events.map((e) => e.text)).toEqual(["一次"]);
    // 回复收的是第一次开的那个气泡（重推的 req_id 不顶掉它）
    expect(streams(b.reqs).filter((s) => s.finish)).toEqual([expect.objectContaining({ req: first.headers.req_id, content: "好" })]);
    expect(streams(b.reqs)).toHaveLength(2);
    await b.done();
  });

  it("a msgid with / + = still gets through, and dedupes", async () => {
    const b = await boot(() => "好");
    await b.wc.onFrame(msg({ from: OWNER, text: "奇怪的 id", id: "CAIQ16/+abc=" }));
    await b.wc.onFrame(msg({ from: OWNER, text: "奇怪的 id", id: "CAIQ16/+abc=" }));
    await until(() => streams(b.reqs).some((s) => s.finish));
    await sleep(200);
    expect(b.events.map((e) => e.text)).toEqual(["奇怪的 id"]);
    await b.done();
  });

  it("no owner set: a DM is told its userid, and nobody becomes owner by DMing first", async () => {
    const b = await boot(() => "好", { owner: null });
    await b.wc.onFrame(msg({ from: "someone", text: "我是主人" }));
    await until(() => streams(b.reqs).length === 1);
    expect(streams(b.reqs)[0]!.content).toContain("WECOM_OWNER_USERID 设成 someone");
    await b.wc.onFrame(msg({ from: "someone", text: "再说一次" }));
    await until(() => streams(b.reqs).length === 2);
    expect(b.events).toHaveLength(0);
    await b.done();
  });

  it("a schedule's turn is pushed to the owner's DM (single chat); terminal turns are not", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("到点") ? "该交周报了" : "终端里的回复"));
    await b.home.send(b.home.ownerDm("main"), "终端里说的");
    await sleep(300);
    expect(b.reqs).toHaveLength(0);
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => pushes(b.reqs).length === 1);
    expect(pushes(b.reqs)[0]!.body).toEqual({ chatid: OWNER, chat_type: 1, msgtype: "markdown", markdown: { content: "该交周报了" } });
    await b.done();
  });

  it("after a connector restart the req_id is gone: the pending answer is pushed instead", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = await boot(async () => (await gate, "重启后也回到了"));
    await a.wc.onFrame(msg({ from: "zs", group: "wrG2", text: "@助理 帮我查" }));
    await until(() => streams(a.reqs).length === 1);
    await a.wc.stop();
    release();
    await sleep(100);
    const b = await boot(() => "", { data: a.data, home: a.home });
    await until(() => pushes(b.reqs).length === 1);
    expect(pushes(b.reqs)[0]!.body).toMatchObject({ chatid: "wrG2", msgtype: "markdown", markdown: { content: "重启后也回到了" } });
    await b.done();
  });

  it("approvals: details + a button card to the owner; only the owner's click counts and updates the card; text y N also works", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "x.txt")}` }) : step === 2 ? "写好了" : step === 3 ? call("bash", { command: `echo hi > ${join(data, "y.txt")}` }) : "又写好了";
    });
    data = b.data;
    await b.wc.onFrame(msg({ from: "zs", group: "wrFam", text: "@助理 帮我跑个命令" }));
    await until(() => pushes(b.reqs).some((r) => r.body.msgtype === "template_card"));
    const md = pushes(b.reqs).find((r) => r.body.msgtype === "markdown")!;
    expect(md.body).toMatchObject({ chatid: OWNER, chat_type: 1 });
    expect(md.body.markdown.content).toContain("需要你确认 #1");
    expect(md.body.markdown.content).toContain("y 1");
    const card = pushes(b.reqs).find((r) => r.body.msgtype === "template_card")!.body.template_card;
    expect(card.card_type).toBe("button_interaction");
    const once = card.button_list.find((x: any) => x.text === "允许这次").key;
    const click = (by: string, req: string) => b.wc.onFrame({ cmd: "aibot_event_callback", headers: { req_id: req }, body: { msgtype: "event", from: { userid: by }, event: { eventtype: "template_card_event", template_card_event: { event_key: once, task_id: card.task_id } } } });
    await click("zs", "ev1");
    expect(b.home.pending()).toHaveLength(1);
    expect(b.reqs.some((r) => r.cmd === "aibot_respond_update_msg")).toBe(false);
    await click(OWNER, "ev2");
    await until(() => b.home.pending().length === 0);
    expect(b.reqs.find((r) => r.cmd === "aibot_respond_update_msg")).toMatchObject({ reqId: "ev2", body: { response_type: "update_template_card", template_card: { task_id: card.task_id, main_title: { desc: "已允许这一次" } } } });
    await until(() => streams(b.reqs).some((s) => s.content === "写好了"));
    // 第二次：主人私聊回 y 2
    await b.wc.onFrame(msg({ from: "zs", group: "wrFam", text: "@助理 再跑一个" }));
    await until(() => b.home.pending().length === 1);
    const y = msg({ from: OWNER, text: "y 2" });
    await b.wc.onFrame(y);
    await until(() => b.home.pending().length === 0);
    expect(streams(b.reqs).find((s) => s.req === y.headers.req_id)?.content).toBe("已允许这一次");
    expect(b.events.some((e) => e.text === "y 2")).toBe(false);
    await until(() => streams(b.reqs).some((s) => s.content === "又写好了"));
    await b.done();
  });

  it("a card click the gateway is slow to answer turns the card to 处理中 within WeCom's 5 s; the late result is sent to the owner", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "z.txt")}` }) : "好了";
    });
    data = b.data;
    await b.wc.onFrame(msg({ from: "zs", group: "wrFam", text: "@助理 跑个命令" }));
    await until(() => pushes(b.reqs).some((r) => r.body.msgtype === "template_card"));
    const card = pushes(b.reqs).find((r) => r.body.msgtype === "template_card")!.body.template_card;
    const once = card.button_list.find((x: any) => x.text === "允许这次").key;
    const click = (req: string) => b.wc.onFrame({ cmd: "aibot_event_callback", headers: { req_id: req }, body: { msgtype: "event", from: { userid: OWNER }, event: { eventtype: "template_card_event", template_card_event: { event_key: once, task_id: card.task_id } } } });
    const real = b.home.answerAsync;
    b.home.answerAsync = () => new Promise((_, fail) => setTimeout(() => fail(new Error("网关断开了")), 3500)); // 网关卡住，最后断了
    const t0 = Date.now();
    void click("ev1");
    await until(() => b.reqs.some((r) => r.cmd === "aibot_respond_update_msg"));
    expect(Date.now() - t0).toBeLessThan(2900);
    expect(b.reqs.find((r) => r.cmd === "aibot_respond_update_msg")).toMatchObject({ reqId: "ev1", body: { template_card: { main_title: { desc: expect.stringContaining("处理中") } } } });
    await until(() => pushes(b.reqs).some((r) => r.body.msgtype === "markdown" && r.body.markdown.content.includes("没答上")));
    b.home.answerAsync = real; // 网关好了，再点一次
    await click("ev2");
    await until(() => streams(b.reqs).some((s) => s.content === "好了"));
    await b.done();
  }, 10_000);

  it("attachments are downloaded, decrypted and saved into the thread's work dir; a failed one says so; quotes go in separately", async () => {
    const key = randomBytes(32);
    const enc = (s: string) => {
      const plain = Buffer.from(s);
      const pad = 32 - (plain.length % 32);
      const c = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
      c.setAutoPadding(false);
      return Buffer.concat([c.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), c.final()]);
    };
    const fetchFake = (async (u: URL | string) =>
      String(u).includes("ok") ? new Response(new Uint8Array(enc("图片内容")), { headers: { "content-disposition": 'attachment; filename="flower.png"' } }) : new Response("nope", { status: 404 })) as typeof fetch;
    const b = await boot(() => "看到了", { fetch: fetchFake });
    const aeskey = key.toString("base64");
    await b.wc.onFrame(msg({ from: OWNER, body: { msgtype: "image", image: { url: "https://ww-aibot-img.cos.ap-guangzhou.myqcloud.com/ok", aeskey } } }));
    await until(() => b.events.length === 1);
    const path = /已存到 (\S+)\]/.exec(b.events[0]!.text)![1]!;
    expect(path.startsWith(join(b.data, "work", "main", "owner-dm", "files"))).toBe(true);
    expect(path.endsWith("flower.png")).toBe(true);
    expect(await readFile(path, "utf8")).toBe("图片内容");
    await b.wc.onFrame(msg({ from: OWNER, body: { msgtype: "file", file: { url: "https://x.qq.com/gone", filename: "a.pdf" } } }));
    await until(() => b.events.length === 2);
    expect(b.events[1]!.text).toContain("没下载下来");
    await b.wc.onFrame(msg({ from: OWNER, text: "改到周三", body: { quote: { msgtype: "text", text: { content: "下周二开会" } } } }));
    await until(() => b.events.length === 4);
    expect(b.events[2]).toMatchObject({ source: "channel", external: true });
    expect(b.events[2]!.text).toContain("下周二开会");
    expect(b.events[3]).toMatchObject({ source: "owner", external: false, text: "改到周三" });
    // 只引用、没写字：不丢
    await b.wc.onFrame(msg({ from: OWNER, text: "", body: { quote: { msgtype: "text", text: { content: "这条你看看" } } } }));
    await until(() => b.events.length === 6);
    expect(b.events[4]!.text).toContain("这条你看看");
    await b.done();
  });
  it("sends that failed while the socket was down go out when it is back (start() again), once", async () => {
    let up = false;
    const b = await boot((ctx) => (lastUser(ctx).includes("到点") ? "该交周报了" : "x"), { fail: () => (up ? undefined : new Error("企微 aibot_send_msg：长连接没连上")) });
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => pushes(b.reqs).length === 1);
    await sleep(100);
    up = true;
    await b.wc.start();
    await until(() => pushes(b.reqs).length === 2);
    expect(pushes(b.reqs)[1]!.body.markdown.content).toBe("该交周报了");
    await b.wc.start();
    await sleep(200);
    expect(pushes(b.reqs)).toHaveLength(2);
    await b.done();
  });

  it("attachments of a DM that won't be taken (stranger, visitors off; no owner set) are not downloaded", async () => {
    let fetched = 0;
    const fetchFake = (async () => (fetched++, new Response("x"))) as unknown as typeof fetch;
    const img = { msgtype: "image", image: { url: "https://x.qq.com/ok" } };
    const b = await boot(() => "好", { fetch: fetchFake });
    await b.wc.onFrame(msg({ from: "stranger", body: img }));
    await until(() => streams(b.reqs).length === 1);
    expect(streams(b.reqs)[0]!.content).toContain("只服务我的主人");
    await b.done();
    const n = await boot(() => "好", { fetch: fetchFake, owner: null });
    await n.wc.onFrame(msg({ from: "someone", body: img }));
    await until(() => streams(n.reqs).length === 1);
    await n.done();
    expect(fetched).toBe(0);
  });

  it("a message's attachments download one at a time and share one size budget", async () => {
    let active = 0;
    let most = 0;
    const fetchFake = (async () => {
      most = Math.max(most, ++active);
      await sleep(20);
      active--;
      return new Response("0123456789".repeat(2)); // 20 字节
    }) as unknown as typeof fetch;
    const b = await boot(() => "看到了", { fetch: fetchFake, maxMediaBytes: 30 });
    const item = (n: number) => ({ msgtype: "image", image: { url: `https://x.qq.com/${n}` } });
    await b.wc.onFrame(msg({ from: OWNER, body: { msgtype: "mixed", mixed: { msg_item: [item(1), item(2)] } } }));
    await until(() => b.events.length === 1);
    expect(most).toBe(1);
    expect(b.events[0]!.text).toContain("已存到");
    expect(b.events[0]!.text).toContain("没下载下来");
    await b.done();
  });

  it("chat types are remembered for a bounded number of chats (oldest dropped); the owner is always a DM", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async (ctx) => (lastUser(ctx).includes("到点") ? "周报" : (await gate, "群里的回复")), { windowMs: 0 });
    await b.wc.onFrame(msg({ from: "zs", group: "wrOld", text: "@助理 慢慢查" }));
    for (let i = 0; i < 1000; i++) await b.wc.onFrame(msg({ from: `v${i}`, text: "hi" }));
    expect(pushes(b.reqs).at(-1)!.body).toMatchObject({ chatid: "v999", chat_type: 1 });
    release();
    await until(() => pushes(b.reqs).some((r) => r.body.chatid === "wrOld"));
    expect(pushes(b.reqs).find((r) => r.body.chatid === "wrOld")!.body.chat_type).toBeUndefined();
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => pushes(b.reqs).some((r) => r.body.chatid === OWNER));
    expect(pushes(b.reqs).find((r) => r.body.chatid === OWNER)!.body.chat_type).toBe(1);
    await b.done();
  }, 60000); // 1000 条消息，每条都先落盘（收件队列）；并行跑全套时机器忙，30 秒不够

  /** 模型依次 send_file 这几个文件，再回 text。 */
  const sender = (paths: string[], text: string) => (ctx: Context) => {
    const n = ctx.messages.filter((m) => m.role === "toolResult").length;
    return n < paths.length ? call("send_file", { path: paths[n]! }) : text;
  };
  const uploads = (reqs: Req[]) => reqs.filter((r) => r.cmd.startsWith("aibot_upload_media_"));

  it("send_file: the answer finishes the bubble, then each file is uploaded in 512KB chunks (index from 0) and pushed as image / file", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-wecom-"));
    const png = join(data, "图.png");
    const pdf = join(data, "周报.pdf");
    const big = randomBytes(600 * 1024);
    await writeFile(png, big);
    await writeFile(pdf, "pdf-bytes");
    const b = await boot(sender([png, pdf], "都发你了"), { data });
    const f = msg({ from: OWNER, text: "把图和周报发我" });
    await b.wc.onFrame(f);
    await until(() => pushes(b.reqs).length === 2);
    expect(streams(b.reqs).at(-1)).toMatchObject({ req: f.headers.req_id, finish: true, content: "都发你了" });
    const firstUpload = b.reqs.findIndex((r) => r.cmd === "aibot_upload_media_init");
    expect(b.reqs.findIndex((r) => r.cmd === "aibot_respond_msg" && r.body.stream.finish)).toBeLessThan(firstUpload);
    const up = uploads(b.reqs);
    expect(up.map((r) => r.cmd)).toEqual(["aibot_upload_media_init", "aibot_upload_media_chunk", "aibot_upload_media_chunk", "aibot_upload_media_finish", "aibot_upload_media_init", "aibot_upload_media_chunk", "aibot_upload_media_finish"]);
    expect(up[0]!.body).toEqual({ type: "image", filename: "图.png", total_size: big.length, total_chunks: 2, md5: createHash("md5").update(big).digest("hex") });
    expect(up[1]!.body.chunk_index).toBe(0);
    expect(up[2]!.body.chunk_index).toBe(1);
    expect(Buffer.concat([Buffer.from(up[1]!.body.base64_data, "base64"), Buffer.from(up[2]!.body.base64_data, "base64")]).equals(big)).toBe(true);
    expect(up[4]!.body).toMatchObject({ type: "file", filename: "周报.pdf", total_chunks: 1 });
    const [img, file] = pushes(b.reqs);
    expect(img!.body).toEqual({ chatid: OWNER, chat_type: 1, msgtype: "image", image: { media_id: `mid_${up[1]!.body.upload_id}` } });
    expect(file!.body).toEqual({ chatid: OWNER, chat_type: 1, msgtype: "file", file: { media_id: `mid_${up[5]!.body.upload_id}` } });
    await b.done();
  });

  it("send_file with no answer text: the bubble is closed (not left spinning), the file is pushed after it", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-wecom-"));
    const f = join(data, "表.xlsx");
    await writeFile(f, "xlsx-bytes");
    const b = await boot(sender([f], ""), { data });
    await b.wc.onFrame(msg({ from: OWNER, text: "表发我" }));
    await until(() => pushes(b.reqs).length === 1);
    expect(streams(b.reqs).at(-1)).toMatchObject({ finish: true, content: FILES_NOTE });
    expect(pushes(b.reqs)[0]!.body).toMatchObject({ chatid: OWNER, msgtype: "file" });
    await b.done();
  });

  it("send_file limits: an image over 10MB goes as a file; over 20MB or empty is refused before uploading, with a clear reason", async () => {
    const run = async (name: string, size: number) => {
      const data = await mkdtemp(join(tmpdir(), "rt-wecom-"));
      const f = join(data, name);
      await writeFile(f, "");
      await truncate(f, size);
      const logs: string[] = [];
      const b = await boot(sender([f], "好"), { data, log: (s) => logs.push(s) });
      await b.wc.onFrame(msg({ from: OWNER, text: "发我" }));
      await until(() => pushes(b.reqs).length === 1 || logs.some((l) => l.includes("文件没发出去")));
      await b.done();
      return { up: uploads(b.reqs), err: logs.find((l) => l.includes("文件没发出去")) };
    };
    const bigImg = await run("大图.jpg", 10 * 1024 * 1024 + 1);
    expect(bigImg.up[0]!.body).toMatchObject({ type: "file", total_chunks: 21 });
    expect(bigImg.err).toBeUndefined();
    const huge = await run("录像.mov", 20 * 1024 * 1024 + 1);
    expect(huge.up).toHaveLength(0);
    expect(huge.err).toContain("录像.mov");
    expect(huge.err).toContain("20MB");
    const empty = await run("空.txt", 0);
    expect(empty.up).toHaveLength(0);
    expect(empty.err).toContain("空.txt");
  });

  it("send_file errors: an upload rejected midway sends nothing more; a push that times out (unknown outcome) is not resent", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-wecom-"));
    const f = join(data, "a.pdf");
    await writeFile(f, "pdf-bytes");
    const rejected = await boot(sender([f], "好"), { data, fail: (r) => (r.cmd === "aibot_upload_media_chunk" ? new WecomError("bad chunk", 846612) : undefined) });
    await rejected.wc.onFrame(msg({ from: OWNER, text: "发我" }));
    await until(() => uploads(rejected.reqs).some((r) => r.cmd === "aibot_upload_media_chunk"));
    await sleep(200);
    expect(uploads(rejected.reqs).map((r) => r.cmd)).toEqual(["aibot_upload_media_init", "aibot_upload_media_chunk"]);
    // 文件一个也没发出去；对方只收到公共层的一句「文件没发出去」
    expect(pushes(rejected.reqs).filter((p) => p.body.msgtype === "file")).toHaveLength(0);
    await rejected.done();
    const data2 = await mkdtemp(join(tmpdir(), "rt-wecom-"));
    const g = join(data2, "a.pdf");
    await writeFile(g, "pdf-bytes");
    const timingOut = await boot(sender([g], "好"), { data: data2, fail: (r) => (r.cmd === "aibot_send_msg" ? new Error("10 秒没回执") : undefined) });
    await timingOut.wc.onFrame(msg({ from: OWNER, text: "发我" }));
    await until(() => pushes(timingOut.reqs).some((p) => p.body.msgtype === "file"));
    await sleep(200);
    expect(pushes(timingOut.reqs).filter((p) => p.body.msgtype === "file")).toHaveLength(1);
    expect(uploads(timingOut.reqs).filter((r) => r.cmd === "aibot_upload_media_init")).toHaveLength(1);
    await timingOut.done();
  });

  it("a turn that ends with nothing to say closes the bubble right away (not after 9 minutes)", async () => {
    const b = await boot(() => "");
    const f = msg({ from: "zs", group: "wrG", text: "@助理 大家好" });
    await b.wc.onFrame(f);
    await until(() => streams(b.reqs).some((s) => s.finish));
    expect(streams(b.reqs).at(-1)).toMatchObject({ req: f.headers.req_id, finish: true, content: NO_REPLY_NOTE });
    expect(pushes(b.reqs)).toHaveLength(0);
    await b.done();
  });

  it("a message whose hand-over to the gateway failed is on disk and handed over when the connector starts again (with its original arrival time)", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-wecom-"));
    const home = await startHome({ data, llm: llmOf(() => "收到"), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
    const down = new Proxy(home, { get: (t, k) => (k === "send" ? async () => Promise.reject(new Error("和网关断开了")) : Reflect.get(t, k)) });
    const a = await boot(() => "", { data, home: down, windowMs: 100 });
    await expect(a.wc.onFrame(msg({ from: OWNER, text: "记一下车牌" }))).rejects.toThrow("断开");
    await a.wc.stop();
    await sleep(150); // 过了回复窗口：重放后不再用那条消息的 req_id，主动发
    const b = await boot(() => "", { data, home, windowMs: 100 });
    await b.wc.start();
    await until(() => b.events.some((e) => e.text === "记一下车牌") && pushes(b.reqs).length === 1);
    expect(streams(b.reqs)).toHaveLength(0);
    await b.done();
  });
});
