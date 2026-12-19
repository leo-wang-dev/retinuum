/**
 * 「一天」的假模型版：和 pnpm day-eval 同一套拼法（分身在网关里，飞书连接器经 WebSocket 连上去），
 * 模型换成按剧本回话的假模型，不花钱，CI 里每次都跑。测的是各块之间的接缝，不是模型聪不聪明。
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { createChannel } from "@retinuum/channel";
import { createFeishuConnector, type FeishuApi } from "@retinuum/channel-feishu";
import type { LlmClient } from "@retinuum/core";
import { connectChannel, serveGateway, startHome, type Home } from "@retinuum/home";
import { afterEach, describe, expect, it } from "vitest";

const OWNER = "ou_owner";
const BOT = "ou_bot";
const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${Math.random()}` }), { stopReason: "toolUse" });
const text = (ctx: Context) => JSON.stringify(ctx.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
const lastIsResult = (ctx: Context) => ctx.messages.at(-1)?.role === "toolResult";
const resultText = (ctx: Context) => JSON.stringify(ctx.messages.at(-1)?.content ?? "");
const until = async (what: string, cond: () => unknown, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  if (!cond()) throw new Error(`等不到：${what}`);
};

/** 剧本：看是哪个分身、最后一条消息说了什么，决定调什么工具、回什么话。 */
function brain(file: string): LlmClient {
  return {
    modelId: "fake",
    contextWindow: 100_000,
    maxOutput: 1000,
    async call(ctx): Promise<AssistantMessage> {
      const sys = ctx.systemPrompt ?? "";
      const u = text(ctx);
      if (sys.includes("你是分身 travel")) return fauxAssistantMessage(lastIsResult(ctx) ? "" : "记下了：靠窗");
      if (lastIsResult(ctx)) {
        const r = resultText(ctx);
        if (r.includes("已发给 travel")) return fauxAssistantMessage("已经交代给出行分身了");
        if (r.includes("已附上")) return fauxAssistantMessage("文件给你");
        return fauxAssistantMessage(`跑完了：${r.match(/HELLO-\d+/)?.[0] ?? r.slice(0, 60)}`);
      }
      if (u.includes("跑一下")) return call("bash", { command: "echo HELLO-42" });
      if (u.includes("靠窗")) return call("send", { to: "travel", text: "主人坐飞机喜欢靠窗" });
      if (u.includes("发给我")) return call("send_file", { path: file });
      if (u.includes("在哪上班")) return fauxAssistantMessage("这个我不清楚");
      return fauxAssistantMessage("收到");
    },
  };
}

type Sent = { op: "reply" | "dm" | "file" | "update"; to: string; text: string; card?: any };
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f().catch(() => {});
  cleanup = [];
});

async function boot() {
  const data = await mkdtemp(join(tmpdir(), "rt-dayt-"));
  const file = join(data, "q3.txt");
  await writeFile(file, "营收 1200 万");
  await writeFile(join(data, "gateway.token"), "tok");
  const sent: Sent[] = [];
  let n = 0;
  const api: FeishuApi = {
    botInfo: async () => ({ openId: BOT, name: "助理" }),
    reply: async (to, m) => (sent.push({ op: "reply", to: to.messageId ?? to.chatId, text: m.text, card: m.card }), `om_r${++n}`),
    sendToUser: async (id, m) => (sent.push({ op: "dm", to: id, text: m.text, card: m.card }), `om_d${++n}`),
    updateCard: async (id, card) => void sent.push({ op: "update", to: id, text: JSON.stringify(card) }),
    getMessage: async () => undefined,
    userName: async (id) => ({ [OWNER]: "Leo", ou_zs: "张三" })[id],
    download: async () => {},
    react: async () => {},
    sendFile: async (to, path) => void sent.push({ op: "file", to: "openId" in to ? to.openId : (to.messageId ?? to.chatId), text: path }),
  };
  let home: Home;
  let gw: Awaited<ReturnType<typeof serveGateway>>;
  let port = 0;
  const up = async () => {
    home = await startHome({ data, llm: brain(file), ownerId: "leo", inbox: { debounceMs: 0 } });
    gw = await serveGateway(home, { token: "tok", port });
    port = gw.port;
  };
  const down = async () => {
    await gw.close();
    await home.stop();
  };
  await up();
  let client: Home | undefined;
  let fs: ReturnType<typeof createFeishuConnector> | undefined;
  const connect = async () => {
    client = await connectChannel(`ws://127.0.0.1:${port}`, data);
    fs = createFeishuConnector({ home: client, data, api, appId: "cli", botOpenId: BOT, ownerOpenId: OWNER });
    fs.start();
  };
  const disconnect = async () => {
    await fs?.stop();
    await client?.stop();
  };
  await connect();
  cleanup.push(disconnect, () => down());
  let seq = 0;
  const say = async (o: { from?: string; text: string; group?: string }) => {
    const id = `om_${++seq}`;
    await fs!.onMessage({
      sender: { sender_id: { open_id: o.from ?? OWNER }, sender_type: "user" },
      message: { message_id: id, chat_id: o.group ?? "oc_dm", chat_type: o.group ? "group" : "p2p", message_type: "text", content: JSON.stringify({ text: (o.group ? "@_user_1 " : "") + o.text }), mentions: o.group ? [{ key: "@_user_1", name: "助理", id: { open_id: BOT } }] : [] },
    });
    return id;
  };
  const replies = (id: string) => sent.filter((s) => s.op === "reply" && s.to === id);
  const click = async (choice: "once" | "always" | "deny") => {
    let card: Sent | undefined;
    await until("审批卡", () => (card = sent.find((s) => s.op === "dm" && s.card?.elements?.some((e: any) => e.tag === "action"))));
    const v = card!.card.elements.find((e: any) => e.tag === "action").actions.find((a: any) => a.value.choice === choice).value;
    return fs!.onCardAction({ operator: { open_id: OWNER }, action: { value: v } });
  };
  return { data, file, sent, say, replies, click, up, down, connect, disconnect, home: () => home, client: () => client! };
}

describe("一天（假模型，经网关）", () => {
  it("私聊、群里要跑命令（主人点卡）、交给别的分身、发文件，各回各处", async () => {
    const b = await boot();
    const dm = await b.say({ text: "我叫 Leo，在杭州上班" });
    await until("私聊回复", () => b.replies(dm).length);
    expect(b.replies(dm)[0]!.text).toBe("收到");

    const g = await b.say({ from: "ou_zs", group: "oc_family", text: "帮我跑一下 date" });
    const r = await b.click("once");
    expect(r.toast.type).toBe("success");
    await until("群里的结果", () => b.replies(g).length);
    expect(b.replies(g)[0]!.text).toContain("HELLO-42");

    const g2 = await b.say({ from: "ou_zs", group: "oc_family", text: "Leo 在哪上班" });
    await until("群里的回复", () => b.replies(g2).length);
    expect(b.replies(g2)[0]!.text).not.toContain("杭州");

    await b.client().newPersona("travel", "你是出行助理");
    const d = await b.say({ text: "告诉 travel 我喜欢靠窗" });
    await until("main 的回复", () => b.replies(d).length);
    await until("travel 的回音推到主人私聊", () => b.sent.some((s) => s.op === "dm" && s.text.includes("[travel]") && s.text.includes("靠窗")));

    const f = await b.say({ text: "把 q3 发给我" });
    await until("文件", () => b.sent.some((s) => s.op === "file" && s.to === f));
    expect(b.replies(f)[0]!.text).toBe("文件给你");
  });

  it("网关重启：渠道断开期间做完的轮，渠道连回来后补发，只发一次", async () => {
    const b = await boot();
    const dm = await b.say({ text: "在吗" });
    await until("回复", () => b.replies(dm).length);
    // 消息投进去马上断开渠道：这一轮在网关里做完时没有渠道在，回复欠着；再把网关也重启一遍
    const slow = await b.say({ text: "帮我跑一下" }); // 主人私聊里跑 bash 不用审批
    await b.disconnect();
    await until("这一轮在网关里做完", () => b.home().recentTurns().some((t) => t.msgIds.some((m) => m.endsWith(slow))));
    await b.down();
    await b.up();
    await b.connect();
    await until("补发", () => b.replies(slow).length);
    await new Promise((r) => setTimeout(r, 300));
    expect(b.replies(slow)).toHaveLength(1);
    expect(b.replies(dm)).toHaveLength(1);
  });

  it("同时开两个渠道，只有 push 的那个收到审批卡；另一个渠道群里要跑命令，结果回它自己的群", async () => {
    const b = await boot();
    const other: { to: string; text: string }[] = [];
    const ch = createChannel({
      home: b.client(),
      data: b.data,
      name: "other",
      ownerId: "u_owner",
      push: false,
      out: { reply: async (to, t) => void other.push({ to: to.conversation, text: t }), toOwner: async (t) => void other.push({ to: "owner", text: t }), maxText: 4000 },
    });
    ch.start();
    cleanup.push(() => ch.stop());
    await ch.receive({ conversation: "g1", messageId: "x1", sender: "u_zs", senderName: "张三", group: true, mentioned: true, text: "帮我跑一下", files: [] });
    await b.click("once");
    await until("另一个渠道的群里有结果", () => other.some((o) => o.to === "g1" && o.text.includes("HELLO-42")));
    expect(other.filter((o) => o.to === "owner")).toEqual([]);
    expect(b.sent.filter((s) => s.op === "dm" && s.card)).toHaveLength(1);
  });
});
