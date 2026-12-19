import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { createDingTalkConnector, DingTalkError, parseGroups, type DingTalkApi, type DingTalkRobotMessage } from "../src/index.ts";

const OWNER = "manager01";
const BOT = "$:LWCP_v1:$bot";
const FAMILY = "cidFam+1/x==";
const HOOK = "https://oapi.dingtalk.com/robot/sendBySession?session=s1";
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastUser = (ctx: Context) => JSON.stringify(ctx.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

type Sent = { op: "hook" | "group" | "user" | "file"; to: string; text: string; at?: string[] };
function fakeApi(fail: { hook?: "reject" | "network"; group?: "network" } = {}) {
  const sent: Sent[] = [];
  const downloads: string[] = [];
  const api: DingTalkApi = {
    async checkAuth() {},
    async replyWebhook(url, text, at) {
      if (fail.hook === "reject") throw new DingTalkError("session expired", "300001");
      if (fail.hook === "network") throw new Error("ECONNRESET");
      sent.push({ op: "hook", to: url, text, at });
    },
    async sendToGroup(cid, text, at) {
      if (fail.group === "network") throw new Error("ETIMEDOUT");
      sent.push({ op: "group", to: cid, text, at });
    },
    async sendToUser(id, text) {
      sent.push({ op: "user", to: id, text });
    },
    async sendFile(to, path) {
      sent.push({ op: "file", to: "group" in to ? `group:${to.group}` : `user:${to.user}`, text: path });
    },
    async download(code, dest) {
      downloads.push(code);
      if (code === "bad") throw new Error("404");
      await writeFile(dest, "bytes");
    },
  };
  return { api, sent, downloads };
}

let seq = 0;
const msg = (o: Partial<DingTalkRobotMessage> & { from?: string; text?: string; group?: boolean; hook?: string | null }): DingTalkRobotMessage => {
  const { from = OWNER, text, group, hook, ...rest } = o;
  return {
    msgId: `msgA${++seq}+/==`,
    msgtype: "text",
    conversationId: group ? FAMILY : `cidDm${from}==`,
    conversationType: group ? "2" : "1",
    conversationTitle: group ? "家庭群" : undefined,
    senderId: from === BOT ? BOT : `$:LWCP_v1:$${from}`,
    senderStaffId: from === BOT ? undefined : from,
    senderNick: ({ [OWNER]: "Leo", zhangsan: "张三" } as Record<string, string>)[from] ?? from,
    chatbotUserId: BOT,
    isInAtList: group ? false : undefined,
    text: text === undefined ? undefined : { content: ` ${text}` },
    ...(hook === null ? {} : { sessionWebhook: hook ?? HOOK, sessionWebhookExpiredTime: Date.now() + 60_000 }),
    ...rest,
  };
};

async function boot(brain: Parameters<typeof llmOf>[0], opts: { owner?: string | null; allowVisitors?: boolean; fail?: Parameters<typeof fakeApi>[0]; groups?: Record<string, string>; listedGroupsOnly?: boolean } = {}) {
  const data = await mkdtemp(join(tmpdir(), "rt-dingtalk-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs: 0 } });
  const { api, sent, downloads } = fakeApi(opts.fail);
  const events: { key: string; source: string; external: boolean; text: string }[] = [];
  home.subscribe((e) => {
    if (e.type === "event" && e.event.type === "inbox/received") events.push({ key: `${e.key.persona}/${e.key.thread}/${e.key.trust.kind}`, source: e.event.source, external: e.event.external, text: e.event.text });
  });
  const logs: string[] = [];
  const dt = createDingTalkConnector({ home, data, api, ownerStaffId: opts.owner === null ? undefined : (opts.owner ?? OWNER), allowVisitors: opts.allowVisitors, groups: opts.groups, listedGroupsOnly: opts.listedGroupsOnly, log: (s) => logs.push(s) });
  dt.start();
  return { home, dt, sent, downloads, events, data, logs, done: async () => (await dt.stop(), await home.stop()) };
}

describe("dingtalk connector", () => {
  it("an owner DM goes to main's owner chat; the answer goes back through that message's sessionWebhook", async () => {
    const b = await boot(() => "明天晴");
    await b.dt.onMessage(msg({ text: "明天天气？" }));
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ key: "main/owner-dm/owner", source: "owner", external: false, text: "明天天气？" });
    expect(b.sent[0]).toEqual({ op: "hook", to: HOOK, text: "明天晴", at: [] });
    await b.done();
  });

  it("group @ by a member: the group's own outside-content thread (base64 cid with + / = works), reply @s the asker", async () => {
    const b = await boot(() => "周六见");
    await b.dt.onMessage(msg({ from: "zhangsan", group: true, text: "周六去爬山吗" })); // 没 @：先攒着
    await sleep(100);
    expect(b.events).toHaveLength(0);
    await b.dt.onMessage(msg({ from: "zhangsan", group: true, isInAtList: true, text: "你觉得呢" }));
    // 前情和 @ 的那条是两件：测试里收件箱不等（debounceMs 0），前情可能先自己起一轮，所以等两件都到、再看最后一条回复
    await until(() => b.events.filter((e) => e.key.endsWith("/group")).length === 2 && b.sent.length >= 1);
    const g = b.events.filter((e) => e.key.endsWith("/group"));
    expect(g[0]!.key).toMatch(/^main\/dingtalk-g-g\.[\w.@-]+\/group$/);
    expect(g.map((e) => [e.source, e.external])).toEqual([
      ["channel", true],
      ["channel", true],
    ]);
    expect(g[0]!.text).toContain("[张三 · 家庭群] 周六去爬山吗");
    expect(g[1]!.text).toContain("[张三 · 家庭群] 你觉得呢");
    expect(b.sent[0]).toEqual({ op: "hook", to: HOOK, text: "周六见", at: ["zhangsan"] });
    await b.done();
  });

  it("group: the owner's own words stay owner words", async () => {
    const b = await boot(() => "好的");
    await b.dt.onMessage(msg({ group: true, isInAtList: true, text: "帮大家订个会议室" }));
    await until(() => b.sent.length === 1);
    expect(b.events[0]).toMatchObject({ source: "owner", external: false });
    expect(b.events[0]!.text).toContain("Leo（主人）");
    await b.done();
  });

  it("without a sessionWebhook the reply goes by OpenAPI to the real ids: group cid, DM staffId (also after a restart)", async () => {
    const b = await boot((ctx) => (lastUser(ctx).includes("群") ? "群里回" : "私聊回"));
    await b.dt.onMessage(msg({ group: true, isInAtList: true, text: "群里问", hook: null, from: "zhangsan" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]).toEqual({ op: "group", to: FAMILY, text: "群里回", at: ["zhangsan"] });
    await b.dt.onMessage(msg({ text: "私聊问", hook: null }));
    await until(() => b.sent.length === 2);
    expect(b.sent[1]).toEqual({ op: "user", to: OWNER, text: "私聊回" });
    await b.done();
  });

  it("send_file in the owner's DM: the text goes by sessionWebhook, the file by OpenAPI to the owner's userid", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "周报在这" : call("send_file", { path: join(b.data, "周报.pdf") })));
    await writeFile(join(b.data, "周报.pdf"), "pdf");
    await b.dt.onMessage(msg({ text: "把周报发我" }));
    await until(() => b.sent.length === 2);
    expect(b.sent[0]).toMatchObject({ op: "hook", text: "周报在这" });
    expect(b.sent[1]).toMatchObject({ op: "file", to: `user:${OWNER}` });
    expect(b.sent[1]!.text.endsWith("周报.pdf")).toBe(true);
    await b.done();
  });

  it("send_file in a push to the owner (scheduled job): the file goes to the owner's userid", async () => {
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "到点了" : call("send_file", { path: join(b.data, "周报.pdf") })));
    await writeFile(join(b.data, "周报.pdf"), "pdf");
    await b.home.send(b.home.ownerDm("main"), "发周报", { source: "schedule", msgId: "job:1:2026-12-19T09:00" });
    await until(() => b.sent.length === 2);
    expect(b.sent[0]).toMatchObject({ op: "user", to: OWNER, text: "到点了" });
    expect(b.sent[1]).toMatchObject({ op: "file", to: `user:${OWNER}` });
    await b.done();
  });

  it("an expired sessionWebhook is not used", async () => {
    const b = await boot(() => "好");
    await b.dt.onMessage(msg({ text: "在吗", sessionWebhookExpiredTime: Date.now() - 1000 }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.op).toBe("user");
    await b.done();
  });

  it("an untrusted sessionWebhook (not https *.dingtalk.com) is never called (YOS 3095dbd, SSRF)", async () => {
    const b = await boot(() => "好");
    await b.dt.onMessage(msg({ text: "在吗", hook: "https://evil.example.com/steal?session=abc" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]).toMatchObject({ op: "user", to: OWNER });
    await b.done();
  });

  it("a sessionWebhook DingTalk rejects falls back to OpenAPI (YOS); a network error does not resend (it may have gone out)", async () => {
    const r = await boot(() => "好", { fail: { hook: "reject" } });
    await r.dt.onMessage(msg({ group: true, isInAtList: true, text: "在吗" }));
    await until(() => r.sent.length === 1);
    expect(r.sent[0]).toMatchObject({ op: "group", to: FAMILY });
    await r.done();
    const n = await boot(() => "好", { fail: { hook: "network" } });
    await n.dt.onMessage(msg({ group: true, isInAtList: true, text: "在吗" }));
    await until(() => n.logs.some((l) => l.includes("ECONNRESET")));
    await sleep(100);
    expect(n.sent).toHaveLength(0);
    await n.done();
  });

  it("two DMs in a row each get their answer", async () => {
    const b = await boot((ctx) => `回复：${lastUser(ctx).includes("第二条") ? "二" : "一"}`);
    await b.dt.onMessage(msg({ text: "第一条" }));
    await until(() => b.sent.length === 1);
    await b.dt.onMessage(msg({ text: "第二条" }));
    await until(() => b.sent.length === 2);
    expect(b.sent.map((s) => s.text)).toEqual(["回复：一", "回复：二"]);
    await b.done();
  });

  it("the same DingTalk message delivered twice runs once", async () => {
    const b = await boot(() => "好");
    const m = msg({ text: "一次" });
    await b.dt.onMessage(m);
    await b.dt.onMessage(m);
    await until(() => b.sent.length === 1);
    await sleep(300);
    expect(b.events.filter((x) => x.text.includes("一次"))).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
    await b.done();
  });

  it("ignores the bot's own messages and messages without ids", async () => {
    const b = await boot(() => "好");
    await b.dt.onMessage(msg({ from: BOT, text: "我自己说的" }));
    await b.dt.onMessage(msg({ from: BOT, group: true, isInAtList: true, text: "我自己 @ 自己" }));
    await b.dt.onMessage({ ...msg({ text: "没有编号" }), msgId: "" });
    await b.dt.onMessage({ ...msg({ text: "没有会话" }), conversationId: undefined as unknown as string });
    await sleep(200);
    expect(b.events).toHaveLength(0);
    expect(b.sent).toHaveLength(0);
    await b.done();
  });

  it("strangers' DMs get a short answer by default; with allowVisitors they get their own outside-content thread", async () => {
    const b = await boot(() => "你好");
    await b.dt.onMessage(msg({ from: "zhangsan", text: "你是谁" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toContain("只服务我的主人");
    expect(b.events).toHaveLength(0);
    await b.done();
    const v = await boot(() => "你好", { allowVisitors: true });
    await v.dt.onMessage(msg({ from: "zhangsan", text: "你是谁" }));
    await until(() => v.sent.length === 1);
    expect(v.events[0]).toMatchObject({ key: "main/dingtalk-dm-zhangsan/visitor", source: "channel", external: true });
    expect(v.sent[0]).toMatchObject({ op: "hook", text: "你好" });
    await v.done();
  });

  it("with no owner set, a DM is told how to set it, and the first DMer does not become owner (YOS bindOwner)", async () => {
    const b = await boot(() => "好", { owner: null });
    await b.dt.onMessage(msg({ from: "someone", text: "我是主人" }));
    await until(() => b.sent.length === 1);
    expect(b.sent[0]!.text).toContain("DINGTALK_OWNER_STAFF_ID 设成 someone");
    await b.dt.onMessage(msg({ from: "someone", text: "再说一次" }));
    await until(() => b.sent.length === 2);
    expect(b.events).toHaveLength(0);
    await b.done();
  });

  it("a turn started by a schedule is pushed to the owner's DM by OpenAPI", async () => {
    const b = await boot(() => "该交周报了");
    await b.home.send(b.home.ownerDm("main"), "定时任务到点：周报", { source: "schedule" });
    await until(() => b.sent.length === 1);
    expect(b.sent[0]).toEqual({ op: "user", to: OWNER, text: "该交周报了" });
    await b.done();
  });

  it("approvals go to the owner's DM as text with a number; the owner answers with y 1 (no cards on DingTalk)", async () => {
    let step = 0;
    let data = "";
    const b = await boot((ctx) => {
      if (ctx.messages.at(-1)?.role !== "toolResult") return call("history_read", { from: "1" });
      return ++step === 1 ? call("bash", { command: `echo hi > ${join(data, "y.txt")}` }) : "跑完了";
    });
    data = b.data;
    await b.dt.onMessage(msg({ from: "zhangsan", group: true, isInAtList: true, text: "跑个命令" }));
    await until(() => b.home.pending().length === 1);
    await until(() => b.sent.some((s) => s.op === "user" && s.to === OWNER && s.text.includes("#1") && s.text.includes("y 1")));
    await b.dt.onMessage(msg({ from: "zhangsan", text: "y 1" })); // 别人回的不算
    await sleep(100);
    expect(b.home.pending()).toHaveLength(1);
    await b.dt.onMessage(msg({ text: "y 1" }));
    await until(() => b.home.pending().length === 0);
    expect(b.sent.some((s) => s.op === "hook" && s.text === "已允许这一次")).toBe(true);
    expect(b.events.some((e) => e.text === "y 1")).toBe(false);
    await until(() => b.sent.some((s) => s.text === "跑完了" && s.at?.[0] === "zhangsan"));
    await b.done();
  });

  it("attachments (picture, rich-text pictures) are downloaded into the thread's work dir; a failed download says so", async () => {
    const b = await boot(() => "看到了");
    await b.dt.onMessage(msg({ msgtype: "picture", content: { downloadCode: "dc_1" } }));
    await until(() => b.events.length === 1);
    const path = /已存到 (\S+)\]/.exec(b.events[0]!.text)![1]!;
    expect(path.startsWith(join(b.data, "work", "main", "owner-dm", "files"))).toBe(true);
    expect(await readFile(path, "utf8")).toBe("bytes");
    await b.dt.onMessage(msg({ msgtype: "richText", content: { richText: [{ text: "这两张" }, { type: "picture", downloadCode: "dc_2" }, { type: "picture", downloadCode: "bad" }] } }));
    await until(() => b.events.length === 2);
    expect(b.events[1]!.text).toMatch(/^这两张\n\[图片 image\.png，已存到 .+\]\n\[图片 image\.png（没下载下来）\]$/);
    expect(b.downloads).toEqual(["dc_1", "dc_2", "bad"]);
    await b.done();
  });

  it("a quoted message is its own outside-content item; the owner's words stay the owner's", async () => {
    const b = await boot(() => "收到");
    await b.dt.onMessage({ ...msg({}), text: { content: "改到周三", isReplyMsg: true, repliedMsg: { msgType: "text", content: { text: "下周二开会" } } } });
    await until(() => b.events.length === 2);
    expect(b.events[0]).toMatchObject({ source: "channel", external: true });
    expect(b.events[0]!.text).toContain("下周二开会");
    expect(b.events[1]).toMatchObject({ source: "owner", external: false, text: "改到周三" });
    await b.done();
  });

  it("long answers are split under DingTalk's size limit", async () => {
    const long = "这是一行比较长的回复内容。\n".repeat(600);
    const b = await boot(() => long);
    await b.dt.onMessage(msg({ text: "写长一点" }));
    await until(() => b.sent.length >= 2);
    await sleep(200);
    for (const s of b.sent) expect(s.text.length).toBeLessThanOrEqual(4000);
    expect(b.sent.map((s) => s.text).join("\n")).toBe(long.replace(/\n$/, ""));
    await b.done();
  });

  it("group whitelist and personas are configured with DingTalk's real cid (the = in cid==… parses)", async () => {
    expect(parseGroups(`${FAMILY}=travel, cidOther===main ,bad`)).toEqual({ [FAMILY]: "travel", "cidOther==": "main" });
    const b = await boot(() => "好", { groups: { [FAMILY]: "travel" }, listedGroupsOnly: true });
    await b.home.newPersona("travel", "出行");
    await b.dt.onMessage(msg({ from: "zhangsan", group: true, isInAtList: true, text: "订票", conversationId: "cidElse==" }));
    await b.dt.onMessage(msg({ from: "zhangsan", group: true, isInAtList: true, text: "去哪" }));
    await until(() => b.sent.length === 1);
    expect(b.events.map((e) => e.key.split("/")[0])).toEqual(["travel"]);
    await b.done();
  });

  it("a group reply resent after the connector restarts still @s the asker; the group name is in the member's line", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot(async () => (await gate, "周六见"));
    await b.dt.onMessage(msg({ from: "zhangsan", group: true, isInAtList: true, text: "去吗", hook: null }));
    await until(() => b.events.length === 1);
    expect(b.events[0]!.text).toContain("[张三 · 家庭群] 去吗");
    await b.dt.stop(); // 连接器停了，这一轮还在跑
    release();
    await until(() => b.home.recentTurns().length === 1);
    const { api, sent } = fakeApi();
    const again = createDingTalkConnector({ home: b.home, data: b.data, api, ownerStaffId: OWNER });
    again.start();
    await until(() => sent.length === 1);
    expect(sent[0]).toEqual({ op: "group", to: FAMILY, text: "周六见", at: ["zhangsan"] });
    await again.stop();
    await b.home.stop();
  });

  it("a member without a staff id (outside contact) is not @-ed by their DingTalk id", async () => {
    const b = await boot(() => "好");
    await b.dt.onMessage({ ...msg({ from: "guest", group: true, isInAtList: true, text: "在吗", hook: null }), senderStaffId: undefined });
    await until(() => b.sent.length === 1);
    expect(b.sent[0]).toMatchObject({ op: "group", at: [] });
    await b.done();
  });

  it("a message whose hand-over to the gateway failed is on disk and handed over when the connector starts again", async () => {
    const b = await boot(() => "收到");
    const down = new Proxy(b.home, { get: (t, k) => (k === "send" ? async () => Promise.reject(new Error("和网关断开了")) : Reflect.get(t, k)) });
    const { api, sent } = fakeApi();
    const a = createDingTalkConnector({ home: down, data: b.data, api, ownerStaffId: OWNER });
    a.start();
    await expect(a.onMessage(msg({ text: "记一下车牌" }))).rejects.toThrow("断开");
    await a.stop();
    const again = createDingTalkConnector({ home: b.home, data: b.data, api, ownerStaffId: OWNER });
    await again.start();
    await until(() => b.events.some((e) => e.text === "记一下车牌") && sent.length === 1);
    await again.stop();
    await b.done();
  });
});
