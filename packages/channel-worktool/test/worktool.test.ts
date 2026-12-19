import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { callbackListener, createGroupConnector, createWorkTool, imageExt } from "../src/index.ts";
import { fakeFetch, homeOf, sleep, until, userText, type Brain } from "./helpers.ts";

const API = "https://wt.example/wework/sendRawMessage";
const SECRET = "s3cret-path";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");

async function boot(brain: Brain, o: { now?: () => number; smart?: boolean } = {}) {
  const h = await homeOf(brain, 300);
  const { f, calls } = fakeFetch({ "/wework/sendRawMessage": () => ({ code: 200 }) });
  const wt = createWorkTool({ api: API, robotId: "r1", robotName: "王旭", data: h.data, fetch: f, now: o.now });
  const groupId = (name: string) => wt.parse({ groupName: name, receivedName: "x", spoken: "probe" })!.conversation;
  const gc = createGroupConnector({ home: h.home, data: h.data, sender: wt.sender, atSettleMs: 150, heldMs: 2000, smartSettleMs: 200, smartGroups: o.smart ? [groupId("采购群")] : [] });
  gc.start();
  const server: Server = createServer(callbackListener({ worktool: { secret: SECRET, onBody: (b) => { const m = wt.parse(b as object); if (m) gc.accept(m); } } }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: object, path = `/worktool/callback/${SECRET}`) => fetch(base + path, { method: "POST", body: JSON.stringify(body) });
  const sends = () => calls.map((c) => c.body.list[0]);
  return { ...h, wt, gc, post, sends, done: async () => (server.close(), await gc.stop(), await h.home.stop()) };
}
const msg = (o: { text?: string; raw?: string; from?: string; group?: string; id?: string; type?: string; b64?: string; room?: string }) => ({
  groupName: o.group ?? "采购群",
  receivedName: o.from ?? "张姐",
  spoken: o.text ?? "",
  rawSpoken: o.raw ?? o.text ?? "",
  textType: o.type ?? "1",
  roomType: o.room ?? "1",
  messageId: o.id ?? "",
  atMe: "false",
  ...(o.b64 ? { fileBase64: o.b64 } : {}),
});

describe("WorkTool transport", () => {
  it("callbacks need the secret in the path; an @ by nickname (atMe is always false) wakes the group, the reply @s the asker by group name", async () => {
    const b = await boot(() => "报价马上发");
    expect((await b.post(msg({ raw: "@王旭 报个价" }), "/worktool/callback")).status).toBe(404);
    expect((await b.post(msg({ raw: "@王旭 报个价" }), "/worktool/callback/wrong")).status).toBe(404);
    await sleep(300);
    expect(b.events).toHaveLength(0);
    expect((await b.post(msg({ text: "@王旭 报个价" }))).status).toBe(200);
    await until(() => b.sends().length === 1);
    expect(b.sends()[0]).toEqual({ type: 203, titleList: ["采购群"], receivedContent: "报价马上发", atList: ["张姐"] });
    expect(b.events[0]!.text).toContain("[张姐 · 采购群] 报个价");
    expect(b.events[0]).toMatchObject({ source: "channel", external: true });
    await b.done();
  });

  it("ignores its own messages, DMs, nameless groups, phone status events and the empty first voice callback", async () => {
    const b = await boot(() => "好");
    await b.post(msg({ text: "@王旭 我自己", from: "王旭" }));
    await b.post(msg({ text: "@王旭 私聊", room: "2" }));
    await b.post(msg({ text: "@王旭 无名", group: "" }));
    await b.post({ type: 11, status: "floating" });
    await b.post(msg({ text: "", type: "3" }));
    await sleep(1000);
    expect(b.events).toHaveLength(0);
    expect(b.sends()).toHaveLength(0);
    await b.done();
  });

  it("no messageId: the same line again within 15 s is a redelivery (even 1 s apart across a 15 s boundary), later it is a new message (YOS eca7d7a); a reused id with new content is new", async () => {
    let t = 1_004_500; // 再投一次在 1_005_500：跨过了固定 15 秒格子的边界
    const b = await boot(() => "收到", { now: () => t });
    await b.post(msg({ text: "@王旭 好的" }));
    t += 1000;
    await b.post(msg({ text: "@王旭 好的" }));
    await until(() => b.sends().length === 1);
    await sleep(300);
    expect(b.events.filter((e) => e.text.includes("好的"))).toHaveLength(1);
    t += 16_000;
    await b.post(msg({ text: "@王旭 好的" }));
    await until(() => b.sends().length === 2);
    await b.post(msg({ text: "@王旭 第一句", id: "dup" }));
    await until(() => b.sends().length === 3);
    await b.post(msg({ text: "@王旭 第二句", id: "dup" }));
    await until(() => b.sends().length === 4);
    await b.done();
  });

  it("an image sent right after the @ goes into the same turn (YOS 14ebc3c), saved with the right extension", async () => {
    let seen = "";
    const b = await boot((ctx) => ((seen = userText(ctx)), "看到图了"));
    await b.post(msg({ text: "@王旭 这个款多少钱" }));
    await b.post(msg({ type: "2", b64: JPEG }));
    await until(() => b.sends().length === 1);
    expect(b.turns()).toBe(1);
    expect(seen).toContain("这个款多少钱");
    const path = /已存到 (\S+?\.jpg)\]/.exec(seen)![1]!;
    expect((await readFile(path)).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(b.sends()[0].atList).toEqual(["张姐"]);
    await b.done();
  });

  it("an image sent before the @ is held and comes along with it (the shared buffer keeps only text)", async () => {
    let seen = "";
    const b = await boot((ctx) => ((seen = userText(ctx)), "这款 30 元"));
    await b.post(msg({ type: "2", b64: JPEG }));
    await sleep(100);
    await b.post(msg({ text: "@王旭 上面这个" }));
    await until(() => b.sends().length === 1);
    expect(seen).toMatch(/已存到 \S+\.jpg/);
    await b.done();
  });

  it("unmentioned lines wait in the shared buffer and come in with the next @", async () => {
    let seen = "";
    const b = await boot((ctx) => ((seen = userText(ctx)), "好"));
    await b.post(msg({ text: "明天要 200 件", from: "李哥" }));
    await sleep(100);
    expect(b.events).toHaveLength(0);
    await b.post(msg({ text: "@王旭 能做吗" }));
    await until(() => b.sends().length === 1);
    expect(seen).toContain("[李哥 · 采购群] 明天要 200 件");
    await b.done();
  });

  it("smart group: a burst becomes one turn; an empty final reply sends nothing; a real reply goes out without @-ing anyone", async () => {
    let n = 0;
    const b = await boot(() => (++n === 1 ? "" : "我来回答：可以"), { smart: true });
    await b.post(msg({ text: "大家好" }));
    await b.post(msg({ text: "今天天气不错", from: "李哥" }));
    await until(() => b.turns() === 1);
    await sleep(300);
    expect(b.sends()).toHaveLength(0);
    await b.post(msg({ text: "这单能 3 天交吗" }));
    await until(() => b.sends().length === 1);
    expect(b.turns()).toBe(2);
    expect(b.sends()[0]).toMatchObject({ receivedContent: "我来回答：可以", atList: [] });
    await b.done();
  });

  it("WorkTool can't send files (type 218 needs a public URL the phone can fetch): the reply names the file instead, without the local path", async () => {
    const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? "发了" : call("send_file", { path: join(b.data, "报价.pdf") })));
    await writeFile(join(b.data, "报价.pdf"), "pdf");
    await b.post(msg({ text: "@王旭 发下报价" }));
    await until(() => b.home.pending().length === 1);
    const p = b.home.pending()[0]!;
    b.home.answer(p.key, p.seq, "once");
    await until(() => b.sends().length === 1);
    expect(b.sends()[0].receivedContent).toContain("附件这个渠道发不了：报价.pdf");
    expect(b.sends()[0].receivedContent).not.toContain(b.data);
    expect(b.sends().every((s) => s.type === 203)).toBe(true);
    await b.done();
  });

  it("long replies are split, only the first part @s", async () => {
    const b = await boot(() => "长".repeat(2500));
    await b.post(msg({ text: "@王旭 详细说说" }));
    await until(() => b.sends().length === 2);
    expect(b.sends().map((s) => [s.receivedContent.length, s.atList])).toEqual([
      [2000, ["张姐"]],
      [500, []],
    ]);
    await b.done();
  });
});

describe("imageExt", () => {
  it("knows jpg/png/webp/gif by their bytes", () => {
    expect(imageExt(Buffer.from([0xff, 0xd8, 0]))).toBe(".jpg");
    expect(imageExt(Buffer.from("89504e470d0a", "hex"))).toBe(".png");
    expect(imageExt(Buffer.from("RIFF0000WEBPxx", "latin1"))).toBe(".webp");
    expect(imageExt(Buffer.from("GIF89a", "latin1"))).toBe(".gif");
  });
});
