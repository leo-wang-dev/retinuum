import { createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { callbackListener, createGroupConnector, createXingyun, parseBigJson, parseEventText, parseQuote, stringifyBig, verifySignature } from "../src/index.ts";
import { fakeFetch, homeOf, sleep, until, userText, type Brain } from "./helpers.ts";

const SELF = 1688850000000000123n; // 19 位，超出安全整数
const ROOM = 10975267250814891n;
const ZHANG = 1688851234567890123n; // 也超出安全整数
const OWNER = 7881300000000777n;
const SECRET = "whsec_test";

// ---- 最小 protobuf 编码（造 @ 和引用） ----
const varint = (n: bigint) => {
  const out: number[] = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Buffer.from(out);
};
const vf = (field: number, n: bigint) => Buffer.concat([varint(BigInt((field << 3) | 0)), varint(n)]);
const lf = (field: number, v: Buffer | string) => {
  const b = Buffer.from(v);
  return Buffer.concat([varint(BigInt((field << 3) | 2)), varint(BigInt(b.length)), b]);
};
const mention = (id: bigint, name: string) => ({ type: 10, text: Buffer.concat([vf(1, id), lf(2, name)]).toString("base64") });
const quoteOf = (from: bigint, name: string, text: string) => lf(1002, lf(1, Buffer.concat([vf(1, from), lf(6, name), lf(101, lf(1, lf(2, lf(1, text))))]))).toString("base64");

describe("星云 protocol", () => {
  it("parseEventText: type 10 gives the mentioned userId (body skips it), type 5 adds the @", () => {
    const p = parseEventText([{ type: 10, text: "CIKQ+baCgIAOEgblsI/mmI4=" }, { type: 0, text: "@小明 明天上午开会" }]);
    expect(p).toEqual({ text: "@小明 明天上午开会", mentions: [{ userId: "7881300000000002", name: "小明" }] });
    expect(parseEventText([{ type: 5, text: "所有人" }, { type: 0, text: " 开会" }, { type: 3, text: "[微笑]" }])).toEqual({ text: "@所有人 开会[微笑]", mentions: [{ userId: "all", name: "所有人" }] });
    expect(parseEventText(null)).toEqual({ text: "", mentions: [] });
  });

  it("big integers survive both ways; numbers inside text are untouched", () => {
    const j = parseBigJson('{"roomId":10975267250814891,"small":5,"text":"单号 10975267250814891"}');
    expect(j).toEqual({ roomId: "10975267250814891", small: 5, text: "单号 10975267250814891" });
    expect(stringifyBig({ userId: SELF, n: 1 })).toBe('{"userId":1688850000000000123,"n":1}');
  });

  it("signature: HMAC over timestamp.body; wrong secret, missing headers or a changed body fail", () => {
    const raw = Buffer.from('{"events":[]}');
    const sig = createHmac("sha256", SECRET).update(`123.`).update(raw).digest("hex");
    expect(verifySignature({ secret: SECRET, timestamp: "123", signature: sig, rawBody: raw })).toBe(true);
    expect(verifySignature({ secret: "other", timestamp: "123", signature: sig, rawBody: raw })).toBe(false);
    expect(verifySignature({ secret: SECRET, timestamp: "124", signature: sig, rawBody: raw })).toBe(false);
    expect(verifySignature({ secret: SECRET, timestamp: "123", signature: sig, rawBody: Buffer.from('{"events":[1]}') })).toBe(false);
    expect(verifySignature({ secret: "", timestamp: "123", signature: sig, rawBody: raw })).toBe(false);
  });

  it("parseQuote reads who was quoted and what they said; garbage gives nothing", () => {
    expect(parseQuote(quoteOf(SELF, "王旭", "上次报价 30 元"))).toEqual({ userId: String(SELF), name: "王旭", text: "上次报价 30 元" });
    expect(parseQuote("not-protobuf!!")).toBeUndefined();
    expect(parseQuote(undefined)).toBeUndefined();
  });
});

let seq = 0;
const ev = (o: { from?: bigint; content?: unknown[]; type?: number; age?: number; extra?: string; appInfo?: string; id?: number; syncKey?: number; content2?: object; room?: bigint }) => ({
  id: BigInt(o.id ?? 1001900 + ++seq),
  roomId: o.room ?? ROOM,
  messageType: 1,
  contentType: o.type ?? 0,
  fromUserId: o.from ?? ZHANG,
  content: o.content2 ?? o.content ?? [],
  sendTime: Math.floor((Date.now() - (o.age ?? 0)) / 1000),
  ...(o.extra ? { extraData: o.extra } : {}),
  ...(o.appInfo ? { appInfo: o.appInfo } : {}),
  ...(o.syncKey ? { syncKey: o.syncKey } : {}),
});

async function boot(brain: Brain, o: { data?: string; smart?: boolean; sync?: unknown[] } = {}) {
  const h = await homeOf(brain, 300);
  const data = o.data ?? h.data;
  const { f, calls } = fakeFetch({
    "/api/personal/getInfo": () => `{"ok":true,"code":0,"data":{"uin":${SELF},"name":"王旭"}}`,
    "/api/contact/getUserProfileDetail": (b) => ({ ok: true, code: 0, data: [{ vid: b.userIdList[0], info: { name: { [String(ZHANG)]: "张姐", [String(OWNER)]: "Leo" }[String(b.userIdList[0])] ?? "" } }] }),
    "/api/message/sendText": () => ({ ok: true, code: 0, data: { id: 1 } }),
    "/api/message/sendRichText": () => ({ ok: true, code: 0, data: { id: 2 } }),
    "/api/cdn/download": () => ({ ok: true, code: 0, data: { base64: Buffer.from("jpeg-bytes").toString("base64") } }),
    "/api/message/voiceToTextGetId": () => ({ ok: true, code: 0, data: { voiceId: "v1", queryIntervalMs: 1 } }),
    "/api/message/voiceToTextQuery": () => ({ ok: true, code: 0, data: { isEnd: true, text: "明天发货" } }),
    "/api/cdn/uploadImage": () => ({ ok: true, code: 0, data: { fileId: "img1", aesKey: "k1", size: 3 } }),
    "/api/cdn/uploadFile": () => ({ ok: true, code: 0, data: { fileId: "f1", aesKey: "k2", size: 3 } }),
    "/api/message/sendImage": () => ({ ok: true, code: 0, data: { id: 3 } }),
    "/api/message/sendFile": () => ({ ok: true, code: 0, data: { id: 4 } }),
    "/api/message/sync": () => `{"ok":true,"code":0,"data":{"list":${stringifyBig(o.sync ?? [])},"syncKey":900,"isEnd":true}}`,
  });
  let gc: ReturnType<typeof createGroupConnector>;
  const xy = createXingyun({ apiKey: "k", instance: "inst_1", callbackSecret: SECRET, base: "https://xy.example", data, fetch: f, retryMs: 50, onMessage: (m) => gc.accept(m) });
  gc = createGroupConnector({ home: h.home, data: h.data, sender: xy.sender, ownerId: String(OWNER), atSettleMs: 100, smartSettleMs: 200, smartGroups: o.smart ? [String(ROOM)] : [] });
  gc.start();
  await xy.start();
  const server: Server = createServer(callbackListener({ xingyun: { onRequest: xy.onCallback, checkHeaders: xy.checkHeaders } }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xingyun/callback`;
  const push = async (events: unknown[], o2: { secret?: string; sign?: boolean; ts?: string } = {}) => {
    const body = stringifyBig({ instance_guid: "inst_1", events });
    const ts = o2.ts ?? String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = o2.sign === false ? {} : { "x-nebula-timestamp": ts, "x-nebula-signature": createHmac("sha256", o2.secret ?? SECRET).update(`${ts}.`).update(body).digest("hex") };
    const r = await fetch(url, { method: "POST", body, headers });
    await xy.idle();
    return r.status;
  };
  const sends = () => calls.filter((c) => c.path.startsWith("/api/message/send"));
  return { ...h, xy, gc, push, url, calls, sends, done: async () => (server.close(), xy.stop(), await gc.stop(), await h.home.stop()) };
}

describe("星云 transport", () => {
  it("send_file (approved by the owner): the reply goes out, then each file is uploaded and sent to the group — images as images, the rest as files", async () => {
    const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
    let n = 0;
    const b = await boot((ctx) => (ctx.messages.at(-1)?.role === "toolResult" ? (n++ ? "发了" : call("send_file", { path: join(b.data, "报价.pdf") })) : call("send_file", { path: join(b.data, "图.png") })));
    await writeFile(join(b.data, "图.png"), "png");
    await writeFile(join(b.data, "报价.pdf"), "pdf");
    await b.push([ev({ content: [mention(SELF, "王旭"), { type: 0, text: "@王旭 发下报价" }] })]);
    for (let i = 0; i < 2; i++) {
      await until(() => b.home.pending().length === 1);
      const p = b.home.pending()[0]!;
      b.home.answer(p.key, p.seq, "once");
      // 第二张审批可能紧跟着就来（Linux 上不到 10ms），等的是「刚答的这张没了」，不是「一张都没有」
      await until(() => !b.home.pending().some((x) => x.seq === p.seq));
    }
    await until(() => b.sends().length === 3);
    expect(b.sends().map((s) => s.path)).toEqual(["/api/message/sendRichText", "/api/message/sendImage", "/api/message/sendFile"]);
    const up = b.calls.filter((c) => c.path.startsWith("/api/cdn/upload"));
    expect(up.map((c) => [c.path, c.body.fileName, Buffer.from(c.body.base64, "base64").toString()])).toEqual([
      ["/api/cdn/uploadImage", "图.png", "png"],
      ["/api/cdn/uploadFile", "报价.pdf", "pdf"],
    ]);
    expect(b.sends()[1]!.raw).toContain(`"conversationId":"${ROOM}"`);
    expect(b.sends()[1]!.body.content).toEqual({ fileId: "img1", aesKey: "k1", size: 3 });
    expect(b.sends()[2]!.body.content).toEqual({ fileId: "f1", aesKey: "k2", size: 3, name: "报价.pdf" });
    await b.done();
  });

  it("unsigned or wrongly signed callbacks get 401; a signed @ (type 10) wakes the group and the reply @s the asker with exact ids", async () => {
    const b = await boot(() => "30 元一件");
    const at = ev({ content: [mention(SELF, "王旭"), { type: 0, text: "@王旭 这款多少钱" }] });
    expect(await b.push([at], { sign: false })).toBe(401);
    expect(await b.push([at], { secret: "whsec_other" })).toBe(401);
    await sleep(300);
    expect(b.events).toHaveLength(0);
    expect(await b.push([at])).toBe(200);
    await until(() => b.sends().length === 1);
    const s = b.sends()[0]!;
    expect(s.path).toBe("/api/message/sendRichText");
    expect(s.raw).toContain(`"conversationId":"${ROOM}"`);
    expect(s.raw).toContain(`{"type":5,"userId":${ZHANG}}`);
    expect(s.body.content[1].text).toBe(" 30 元一件");
    expect(b.events[0]!.text).toContain("[张姐] 这款多少钱");
    expect(b.events[0]!.key).toBe(`main/worktool-g-${ROOM}/group`);
    await b.done();
  });

  it("ignores its own messages; @所有人 is not an @; an @ older than 10 minutes (caught up after downtime) does not wake", async () => {
    const b = await boot(() => "好");
    await b.push([ev({ from: SELF, content: [mention(SELF, "王旭"), { type: 0, text: "我自己" }] })]);
    await b.push([ev({ content: [{ type: 5, text: "所有人" }, { type: 0, text: " 开会了" }] })]);
    await b.push([ev({ age: 11 * 60_000, content: [mention(SELF, "王旭"), { type: 0, text: "昨天的问题" }] })]);
    await sleep(1000);
    expect(b.events).toHaveLength(0);
    expect(b.sends()).toHaveLength(0);
    await b.done();
  });

  it("a typed @nickname without the member picker counts (YOS f1f11bf); quoting the bot counts and the quote comes along as outside content (YOS 87fe7bb)", async () => {
    const b = await boot(() => "好");
    await b.push([ev({ content: [{ type: 0, text: "@王旭 在吗" }] })]);
    await until(() => b.sends().length === 1);
    await b.push([ev({ content: [{ type: 0, text: "这个还算数吗" }], extra: quoteOf(SELF, "王旭", "上次报价 30 元") })]);
    await until(() => b.sends().length === 2);
    const q = b.events.find((e) => e.text.includes("上次报价 30 元"))!;
    expect(q).toMatchObject({ source: "channel", external: true });
    expect(q.text).toContain("被引用的消息：王旭：上次报价 30 元");
    await b.done();
  });

  it("a voice re-pushed under a new id is taken once and transcribed; an image is downloaded into the thread", async () => {
    let seen = "";
    const b = await boot((ctx) => ((seen = userText(ctx)), "收到"));
    await b.push([ev({ type: 16, appInfo: "voice-1", content2: { voiceTime: 3 } }), ev({ type: 16, appInfo: "voice-1", content2: { voiceTime: 3 } })]);
    await b.push([ev({ type: 14, content2: { id: "f1", aesKey: "a1" } })]);
    await b.push([ev({ content: [mention(SELF, "王旭"), { type: 0, text: "看看" }] })]);
    await until(() => b.sends().length === 1);
    expect(seen.match(/明天发货/g)).toHaveLength(1);
    const path = /已存到 (\S+?\.jpg)\]/.exec(seen)![1]!;
    expect(await readFile(path, "utf8")).toBe("jpeg-bytes");
    await b.done();
  });

  it("the owner (by userId) speaking in the group stays the owner's words", async () => {
    const b = await boot(() => "好的老板");
    await b.push([ev({ from: OWNER, content: [mention(SELF, "王旭"), { type: 0, text: "给张姐报个价" }] })]);
    await until(() => b.sends().length === 1);
    expect(b.events[0]).toMatchObject({ source: "owner", external: false });
    expect(b.events[0]!.text).toContain("Leo（主人）");
    await b.done();
  });

  it("smart group: when the owner answers before the wait is over, the bot does not chime in (YOS 418b61b)", async () => {
    const b = await boot(() => "我插一句", { smart: true });
    await b.push([ev({ content: [{ type: 0, text: "这单什么时候发" }] })]);
    await b.push([ev({ from: OWNER, content: [{ type: 0, text: "明天发" }] })]);
    await sleep(600);
    expect(b.turns()).toBe(0);
    expect(b.sends()).toHaveLength(0);
    await b.done();
  });

  it("if the account lookup fails once, the event is retried instead of dropped", async () => {
    const h = await homeOf(() => "x");
    const { f } = fakeFetch({
      "/api/personal/getInfo": (() => {
        let n = 0;
        return () => (n++ === 0 ? { ok: false, code: 500, message: "busy" } : `{"ok":true,"code":0,"data":{"uin":${SELF},"name":"王旭"}}`);
      })(),
      "/api/contact/getUserProfileDetail": () => ({ ok: true, code: 0, data: [] }),
    });
    const got: string[] = [];
    const xy = createXingyun({ apiKey: "k", instance: "i", callbackSecret: SECRET, base: "https://xy.example", data: h.data, fetch: f, retryMs: 30, onMessage: (m) => got.push(m.text) });
    const body = Buffer.from(stringifyBig({ events: [ev({ content: [{ type: 0, text: "第一条" }] })] }));
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", SECRET).update(`${ts}.`).update(body).digest("hex");
    expect(xy.onCallback({ "x-nebula-timestamp": ts, "x-nebula-signature": sig }, body)).toBe(200);
    await until(() => got.length === 1);
    expect(got).toEqual(["第一条"]);
    xy.stop();
    await h.home.stop();
  });

  it("after a restart, messages pushed while it was down are caught up from the saved syncKey", async () => {
    const first = await boot(() => "x");
    await first.push([{ ...ev({ content: [{ type: 0, text: "旧消息" }] }), syncKey: 500 }]);
    await first.done();
    const missed = ev({ content: [mention(SELF, "王旭"), { type: 0, text: "停机时问的" }] });
    const b = await boot(() => "补上了", { data: first.data, sync: [missed] });
    await until(() => b.sends().length === 1);
    expect(b.calls.find((c) => c.path === "/api/message/sync")!.body.syncKey).toBe(500);
    await b.done();
  });
  it("a correctly signed callback with a timestamp more than 5 minutes off is refused (a captured request can't be replayed later)", async () => {
    const b = await boot(() => "好");
    const at = ev({ content: [mention(SELF, "王旭"), { type: 0, text: "@王旭 在吗" }] });
    const sec = Math.floor(Date.now() / 1000);
    expect(await b.push([at], { ts: String(sec - 6 * 60) })).toBe(401);
    expect(await b.push([at], { ts: String(sec + 6 * 60) })).toBe(401);
    expect(await b.push([at], { ts: String((sec - 60) * 1000) })).toBe(200); // 毫秒也认
    await until(() => b.sends().length === 1);
    await b.done();
  });

  it("the callback route checks the signature headers before reading the body, and takes at most 1MB", async () => {
    const b = await boot(() => "好");
    const big = Buffer.alloc(2_000_000, 0x20);
    // 没签名头：请求体还没发完就回 401
    const early = await new Promise<number>((resolve, reject) => {
      const req = request(b.url, { method: "POST" }, (res) => (resolve(res.statusCode!), req.destroy()));
      req.on("error", reject);
      req.write(big.subarray(0, 1000));
    });
    expect(early).toBe(401);
    expect((await fetch(b.url, { method: "POST", body: big })).status).toBe(401);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", SECRET).update(`${ts}.`).update(big).digest("hex");
    expect((await fetch(b.url, { method: "POST", body: big, headers: { "x-nebula-timestamp": ts, "x-nebula-signature": sig } })).status).toBe(413);
    await b.done();
  });

  it("groups are handled side by side: a slow event in one group does not hold up another group", async () => {
    const h = await homeOf(() => "x");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const OTHER = 20000000000000001n;
    const { f } = fakeFetch({
      "/api/personal/getInfo": () => `{"ok":true,"code":0,"data":{"uin":${SELF},"name":"王旭"}}`,
      "/api/contact/getUserProfileDetail": async (b) => {
        if (String(b.userIdList[0]) === String(OWNER)) await gate; // 慢：卡在 A 群
        return { ok: true, code: 0, data: [] };
      },
    });
    const got: string[] = [];
    const xy = createXingyun({ apiKey: "k", instance: "i", callbackSecret: SECRET, base: "https://xy.example", data: h.data, fetch: f, onMessage: (m) => got.push(m.text) });
    const send = (events: unknown[]) => {
      const body = Buffer.from(stringifyBig({ events }));
      const ts = String(Math.floor(Date.now() / 1000));
      return xy.onCallback({ "x-nebula-timestamp": ts, "x-nebula-signature": createHmac("sha256", SECRET).update(`${ts}.`).update(body).digest("hex") }, body);
    };
    const state = () => readFile(join(h.data, "worktool", "xingyun.json"), "utf8").then((s) => JSON.parse(s).syncKey as number, () => undefined);
    send([{ ...ev({ from: OWNER, content: [{ type: 0, text: "A 群慢的" }] }), syncKey: 10 }, { ...ev({ content: [{ type: 0, text: "A 群后一条" }] }), syncKey: 12 }]);
    send([{ ...ev({ room: OTHER, content: [{ type: 0, text: "B 群的" }] }), syncKey: 11 }]);
    await until(() => got.includes("B 群的"));
    expect(got).toEqual(["B 群的"]);
    // A 群的 10 还没处理完：syncKey 不能存过它（不然这时崩了，重启补收会跳过它）
    expect(await state()).toBeUndefined();
    release();
    await until(() => got.length === 3);
    expect(got).toEqual(["B 群的", "A 群慢的", "A 群后一条"]);
    await xy.idle();
    expect(await state()).toBe(12);
    xy.stop();
    await h.home.stop();
  });
});
