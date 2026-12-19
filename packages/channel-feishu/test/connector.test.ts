import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { chunks, createFeishuConnector, type FeishuApi, type FeishuMessage, type FeishuReceiveEvent } from "../src/index.ts";

const OWNER = "ou_owner";
const BOT = "ou_bot";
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
const lastUser = (ctx: Context) => JSON.stringify(ctx.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

type Sent = { op: string; to: string; text: string; card: any };
function fakeApi(messages: Record<string, FeishuMessage> = {}) {
  const sent: Sent[] = [];
  const reacts: string[] = [];
  const downloads: string[] = [];
  let n = 0;
  const api: FeishuApi = {
    async botInfo() {
      return { openId: BOT, name: "助理" };
    },
    async reply(to, m) {
      sent.push({ op: "reply", to: to.messageId ?? to.chatId, text: m.text, card: m.card });
      return `om_r${++n}`;
    },
    async sendToUser(openId, m) {
      sent.push({ op: "dm", to: openId, text: m.text, card: m.card });
      return `om_d${++n}`;
    },
    async updateCard(id, card) {
      sent.push({ op: "update", to: id, text: JSON.stringify(card), card });
    },
    async getMessage(id) {
      return messages[id];
    },
    async userName(id) {
      return ({ [OWNER]: "Leo", ou_zs: "张三" } as Record<string, string>)[id];
    },
    async download(mid, key, _type, dest) {
      downloads.push(`${mid}/${key}`);
      if (key === "bad") throw new Error("404");
      await writeFile(dest, "bytes");
    },
    async sendFile(to, path) {
      sent.push({ op: "file", to: "openId" in to ? to.openId : (to.messageId ?? to.chatId), text: path, card: undefined });
    },
    async react(mid) {
      reacts.push(mid);
    },
  };
  return { api, sent, reacts, downloads };
}

let seq = 0;
const ev = (o: { from: string; chat?: string; type?: "p2p" | "group"; text?: string; mention?: boolean; msgType?: string; content?: string; parent?: string; id?: string }): FeishuReceiveEvent => ({
  sender: { sender_id: { open_id: o.from }, sender_type: o.from === BOT ? "app" : "user" },
  message: {
    message_id: o.id ?? `om_${++seq}`,
    chat_id: o.chat ?? (o.type === "group" ? "oc_family" : "oc_dm"),
    chat_type: o.type ?? "p2p",
    message_type: o.msgType ?? "text",
    content: o.content ?? JSON.stringify({ text: (o.mention ? "@_user_1 " : "") + (o.text ?? "") }),
    parent_id: o.parent,
    mentions: o.mention ? [{ key: "@_user_1", name: "助理", id: { open_id: BOT } }] : [],
  },
});

async function boot(brain: (ctx: Context) => string | AssistantMessage | Promise<string | AssistantMessage>, opts: { owner?: string | null; allowVisitors?: boolean; messages?: Record<string, FeishuMessage> } = {}) {
  const data = await mkdtemp(join(tmpdir(), "rt-feishu-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 30 } });
  const { api, sent, reacts, downloads } = fakeApi(opts.messages);
  const events: { key: string; source: string; external: boolean; text: string }[] = [];
  home.subscribe((e) => {
    if (e.type === "event" && e.event.type === "inbox/received") events.push({ key: `${e.key.persona}/${e.key.thread}/${e.key.trust.kind}`, source: e.event.source, external: e.event.external, text: e.event.text });
  });
  const fs = createFeishuConnector({ home, data, api, appId: "cli_app", botOpenId: BOT, ownerOpenId: opts.owner === null ? undefined : (opts.owner ?? OWNER), allowVisitors: opts.allowVisitors });
  fs.start();
  const turnsEnded = () => sent.length;
  return { home, fs, sent, reacts, downloads, events, data, turnsEnded, done: async () => (await fs.stop(), await home.stop()) };
}

describe("feishu connector", () => {
  it("an owner DM goes to main's owner chat, and the answer replies to that message", async () => {
    const b = await boot(() => "明天晴");
    const e = ev({ from: OWNER, text: "明天天气？" });
    await b.fs.onMessage(e);
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ key: "main/owner-dm/owner", source: "owner", external: false });
    expect(b.sent[0]).toMatchObject({ op: "reply", to: e.message.message_id, text: "明天晴" });
    await b.done();
  });

  it("only the final text of a turn is sent, after the tools ran", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "最终答案" : { ...call("read", { path: "/nonexistent" }), content: [{ type: "text", text: "我先读个文件" }, ...call("read", { path: "/nonexistent" }).content] }));
    await b.fs.onMessage(ev({ from: OWNER, text: "读一下" }));
    await until(() => b.sent.length >= 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(b.sent.map((s) => s.text)).toEqual(["最终答案"]);
    await b.done();
  });

  it("two DMs in a row each get their answer (YOS: the second reply was dropped)", async () => {
    const b = await boot((ctx) => `回复：${lastUser(ctx).includes("第二条") ? "二" : "一"}`);
    const a = ev({ from: OWNER, text: "第一条" });
    await b.fs.onMessage(a);
    await until(() => b.sent.length === 1);
    const c = ev({ from: OWNER, text: "第二条" });
    await b.fs.onMessage(c);
    await until(() => b.sent.length === 2);
    expect(b.sent.map((s) => [s.to, s.text])).toEqual([
      [a.message.message_id, "回复：一"],
      [c.message.message_id, "回复：二"],
    ]);
    await b.done();
  });

  it("a DM that arrives during a turn joins it, and the answer replies to the latest message", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const b = await boot(async () => (++calls === 1 ? (await gate, "先回一句") : "两件都办好了"));
    await b.fs.onMessage(ev({ from: OWNER, text: "第一件" }));
    await until(() => calls === 1);
    const second = ev({ from: OWNER, text: "还有第二件" });
    await b.fs.onMessage(second);
    release();
    await until(() => b.sent.length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(b.sent.at(-1)).toMatchObject({ op: "reply", to: second.message.message_id });
    await b.done();
  });

  it("the same Feishu message delivered twice runs once (the platform pushes twice; dedupe survives in the log)", async () => {
    const b = await boot(() => "好");
    const e = ev({ from: OWNER, text: "一次", id: "om_dup" });
    await b.fs.onMessage(e);
    await b.fs.onMessage(e);
    await until(() => b.sent.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(b.events.filter((x) => x.text.includes("一次"))).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
    await b.done();
  });

  it("ignores the bot's own messages", async () => {
    const b = await boot(() => "好");
    await b.fs.onMessage(ev({ from: BOT, text: "我自己说的" }));
    await b.fs.onMessage(ev({ from: BOT, type: "group", text: "我自己 @ 自己", mention: true }));
    await new Promise((r) => setTimeout(r, 200));
    expect(b.events).toHaveLength(0);
    expect(b.sent).toHaveLength(0); // 也不回（不然自己和自己说个没完）
    await b.done();
  });

  it("group: unmentioned messages wait; an @ brings them in as separate outside content, and the reply goes to the group message", async () => {
    const b = await boot(() => "周六见");
    await b.fs.onMessage(ev({ from: "ou_zs", type: "group", text: "周六去爬山吗" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(b.events).toHaveLength(0);
    const at = ev({ from: "ou_zs", type: "group", text: "你觉得呢", mention: true });
    await b.fs.onMessage(at);
    await until(() => b.sent.length === 1);
    const g = b.events.filter((e) => e.key === "main/feishu-g-oc_family/group");
    expect(g.map((e) => [e.source, e.external])).toEqual([
      ["channel", true],
      ["channel", true],
    ]);
    expect(g[0]!.text).toContain("[张三] 周六去爬山吗");
    expect(g[1]!.text).toContain("[张三] @助理 你觉得呢");
    expect(b.sent[0]).toMatchObject({ op: "reply", to: at.message.message_id, text: "周六见" });
    await b.done();
  });

  it("group: the owner's own words stay owner words (not outside content)", async () => {
    const b = await boot(() => "好的");
    await b.fs.onMessage(ev({ from: OWNER, type: "group", text: "帮大家订个会议室", mention: true }));
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ key: "main/feishu-g-oc_family/group", source: "owner", external: false });
    expect(b.events[0]!.text).toContain("Leo（主人）");
    await b.done();
  });

  it("strangers' DMs get a short answer by default; with allowVisitors they get their own outside-content thread", async () => {
    const b = await boot(() => "你好");
    await b.fs.onMessage(ev({ from: "ou_zs", text: "你是谁" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toContain("只服务我的主人");
    expect(b.events).toHaveLength(0);
    await b.done();
    const v = await boot(() => "你好", { allowVisitors: true });
    await v.fs.onMessage(ev({ from: "ou_zs", text: "你是谁" }));
    await until(() => v.sent.length === 1);
    expect(v.events[0]).toMatchObject({ key: "main/feishu-dm-ou_zs/visitor", source: "channel", external: true });
    await v.done();
  });

  it("with no owner set, a DM gets told how to set it, and nobody becomes owner by DMing first (YOS 302dfb6)", async () => {
    const b = await boot(() => "好", { owner: null });
    await b.fs.onMessage(ev({ from: "ou_someone", text: "我是主人" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toContain("FEISHU_OWNER_OPEN_ID 设成 ou_someone");
    expect(b.events).toHaveLength(0);
    await b.done();
  });

  it("a turn started by a schedule (not the owner in the terminal) is pushed to the owner's DM; terminal turns are not", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("到点") ? "该交周报了" : "终端里的回复"));
    await b.home.send(b.home.ownerDm("main"), "终端里说的");
    await new Promise((r) => setTimeout(r, 400));
    expect(b.sent).toHaveLength(0);
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => b.sent.length === 1);
    expect(b.sent[0]).toMatchObject({ op: "dm", to: OWNER, text: "该交周报了" });
    await b.done();
  });

  it("another persona's result is pushed with its name in front", async () => {
    const b = await boot(() => "机票订好了");
    await b.home.newPersona("travel", "查机票");
    await b.home.send(b.home.ownerDm("travel"), "main 发来的消息：订票", { source: "persona" });
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toBe("**[travel]** 机票订好了");
    await b.done();
  });

  it("an approval becomes a card in the owner's DM; only the owner's click answers it; the card then shows the result", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "x.txt")}` }) : "写好了";
    });
    data = b.data;
    // 群里别人 @ 它：这一轮沾染，bash 要主人批
    await b.fs.onMessage(ev({ from: "ou_zs", type: "group", text: "帮我跑个命令", mention: true }));
    await until(() => b.sent.some((s) => s.op === "dm" && JSON.stringify(s.card).includes("需要你确认")));
    const card = b.sent.find((s) => s.op === "dm")!.card;
    const buttons = card.elements.find((e: any) => e.tag === "action").actions;
    const once = buttons.find((x: any) => x.value.choice === "once").value;
    expect(await b.fs.onCardAction({ operator: { open_id: "ou_zs" }, action: { value: once } })).toMatchObject({ toast: { type: "error" } });
    expect(b.home.pending()).toHaveLength(1);
    expect(await b.fs.onCardAction({ operator: { open_id: OWNER }, action: { value: once } })).toMatchObject({ toast: { type: "success" } });
    await until(() => b.sent.some((s) => s.op === "update" && s.text.includes("已允许这一次")));
    expect(await b.fs.onCardAction({ operator: { open_id: OWNER }, action: { value: once } })).toMatchObject({ toast: { type: "info" } });
    await until(() => b.sent.some((s) => s.op === "reply" && s.text === "写好了"));
    await b.done();
  });

  it("a card click the gateway is slow to answer gets 处理中 within Feishu's 3 s; a late failure is told to the owner", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "z.txt")}` }) : "好了";
    });
    data = b.data;
    await b.fs.onMessage(ev({ from: "ou_zs", type: "group", text: "跑个命令", mention: true }));
    await until(() => b.home.pending().length === 1);
    const n = b.home.pending()[0]!.n;
    const real = b.home.answerAsync;
    b.home.answerAsync = () => new Promise((_, fail) => setTimeout(() => fail(new Error("网关断开了")), 3500)); // 网关卡住，最后断了
    const t0 = Date.now();
    expect(await b.fs.onCardAction({ operator: { open_id: OWNER }, action: { value: { n, choice: "once" } } })).toMatchObject({ toast: { type: "info", content: expect.stringContaining("处理中") } });
    expect(Date.now() - t0).toBeLessThan(2900);
    await until(() => b.sent.some((s) => s.op === "dm" && s.text.includes("没答上")));
    b.home.answerAsync = real; // 网关好了，再点一次
    expect(await b.fs.onCardAction({ operator: { open_id: OWNER }, action: { value: { n, choice: "once" } } })).toMatchObject({ toast: { type: "success" } });
    await until(() => b.sent.some((s) => s.op === "reply" && s.text === "好了"));
    await b.done();
  }, 10_000);

  it("when card clicks don't arrive, the owner can answer by text in the DM (y 1)", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "y.txt")}` }) : "跑完了";
    });
    data = b.data;
    await b.fs.onMessage(ev({ from: "ou_zs", type: "group", text: "跑个命令", mention: true }));
    await until(() => b.home.pending().length === 1);
    await until(() => b.sent.some((s) => s.op === "dm" && s.text.includes("#1")));
    await b.fs.onMessage(ev({ from: OWNER, text: "y 1" }));
    await until(() => b.home.pending().length === 0);
    expect(b.sent.some((s) => s.op === "reply" && s.text === "已允许这一次")).toBe(true);
    expect(b.events.some((e) => e.text === "y 1")).toBe(false); // 不当成对 main 说的话
    await until(() => b.sent.some((s) => s.op === "reply" && s.text === "跑完了"));
    await b.done();
  });

  it("a new-format card placeholder is fetched again as the raw card; a quoted message is included", async () => {
    const b = await boot(() => "收到", {
      messages: {
        om_card: { message_id: "om_card", chat_id: "oc_dm", chat_type: "", message_type: "interactive", content: JSON.stringify({ json_card: JSON.stringify({ body: { elements: [{ tag: "markdown", content: "报销单 300 元" }] } }) }) },
        om_parent: { message_id: "om_parent", chat_id: "oc_dm", chat_type: "", message_type: "text", content: JSON.stringify({ text: "下周二开会" }) },
      },
    });
    await b.fs.onMessage(ev({ from: OWNER, id: "om_card", msgType: "interactive", content: JSON.stringify({ elements: [[{ tag: "text", text: "请升级至最新版本客户端，以查看内容" }]] }) }));
    await until(() => b.events.length === 1);
    expect(b.events[0]!.text).toContain("报销单 300 元");
    await b.fs.onMessage(ev({ from: OWNER, text: "改到周三", parent: "om_parent" }));
    // 被引用的消息单独一件、按外部内容（可能是群里别人的话），主人的话还是主人的
    await until(() => b.events.length === 3);
    expect(b.events[1]).toMatchObject({ source: "channel", external: true });
    expect(b.events[1]!.text).toContain("下周二开会");
    expect(b.events[2]).toMatchObject({ source: "owner", external: false, text: "改到周三" });
    await b.done();
  });

  it("attachments are saved into the thread's work dir and the path is given; a failed download says so; the message gets an 'on it' reaction", async () => {
    const b = await boot(() => "看到了");
    const e = ev({ from: OWNER, msgType: "image", content: '{"image_key":"img_1"}' });
    await b.fs.onMessage(e);
    await until(() => b.events.length === 1);
    const path = /已存到 (\S+)\]/.exec(b.events[0]!.text)![1]!;
    expect(path.startsWith(join(b.data, "work", "main", "owner-dm", "files"))).toBe(true);
    expect(await readFile(path, "utf8")).toBe("bytes");
    expect(b.reacts).toEqual([e.message.message_id]);
    await b.fs.onMessage(ev({ from: OWNER, msgType: "file", content: '{"file_key":"bad","file_name":"a.pdf"}' }));
    await until(() => b.events.length === 2);
    expect(b.events[1]!.text).toContain("没下载下来");
    await b.done();
  });
});

describe("chunks", () => {
  it("splits long text at newlines when it can, never inside an emoji", () => {
    const long = "第一段\n".repeat(900) + "x".repeat(10);
    for (const c of chunks(long, 1000)) expect(c.length).toBeLessThanOrEqual(1000);
    expect(chunks(long, 1000).join("\n")).toBe(long.replace(/\n$/, ""));
    const emoji = "a".repeat(999) + "😀" + "b";
    const parts = chunks(emoji, 1000);
    expect(parts[0]!.endsWith("a")).toBe(true);
    expect(parts.join("")).toBe(emoji);
  });

  it("a message received while the gateway drops is on disk before the SDK acks it, and is handed over after the restart (once, even if it had got through)", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-feishu-"));
    const home = await startHome({ data, llm: llmOf(() => "收到"), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
    const received: string[] = [];
    // 按进收件箱（inbox/queued）数：排队的几条可能合成一轮，inbox/received 的文字会连在一起
    home.subscribe((e) => e.type === "event" && e.event.type === "inbox/queued" && received.push(e.event.text));
    const { api, sent } = fakeApi();
    // 网关断了：交接失败（a），交上去了但还没来得及记（b）
    let mode: "down" | "lost-ack" | "up" = "down";
    const flaky = new Proxy(home, {
      get(t, k) {
        if (k !== "send") return Reflect.get(t, k);
        return async (...args: Parameters<typeof home.send>) => {
          if (mode === "down") throw new Error("和网关断开了");
          const r = await t.send(...args);
          if (mode === "lost-ack") throw new Error("和网关断开了");
          return r;
        };
      },
    });
    const mk = (h: typeof home) => createFeishuConnector({ home: h, data, api, appId: "cli_app", botOpenId: BOT, ownerOpenId: OWNER });
    const a = mk(flaky);
    a.start();
    const e1 = ev({ from: OWNER, text: "第一条" });
    const p1 = expect(a.onMessage(e1)).rejects.toThrow("断开"); // SDK 在 handler 返回后就回执：这时必须已经落盘
    expect(await readFile(join(data, "channels", "feishu-inbound.json"), "utf8")).toContain(e1.message.message_id);
    await p1;
    mode = "lost-ack";
    const e2 = ev({ from: OWNER, text: "第二条" });
    await expect(a.onMessage(e2)).rejects.toThrow("断开");
    await until(() => received.includes("第二条"), 15000);
    await a.stop();
    const b = mk(home); // 渠道重启
    await b.start();
    await until(() => received.includes("第一条"), 15000);
    // 重放的「第一条」可能和还在跑的「第二条」合成一轮（回一次），也可能各一轮：等含它的那一轮做完、回复发出去
    const e1Turn = () => home.recentTurns().find((t) => t.msgIds.some((id) => id.includes(e1.message.message_id)));
    await until(() => !!e1Turn() && sent.some((x) => x.op === "reply"), 15000);
    await new Promise((r) => setTimeout(r, 200));
    expect(received.filter((t) => t === "第二条")).toHaveLength(1);
    expect(received.filter((t) => t === "第一条")).toHaveLength(1);
    await b.stop();
    await home.stop();
  }, 20000);
});
