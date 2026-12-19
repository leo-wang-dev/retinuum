/**
 * 企微智能机器人渠道：长连接推来的消息 → 公共渠道（@retinuum/channel），公共渠道要发的 → 企微。
 * 往哪条线、回复给谁、推送、审批都在公共渠道里；这里只管企微的收发。
 *
 * 回复：企微的「回复」是用收到那条消息的 req_id 发流式消息（stream）。流式消息开了 10 分钟内必须结束
 * （YOS 11-30 燕麦实测硬上限，过了报 expired 也续不上），超过就只能主动发（aibot_send_msg）。所以：
 * - 收到要处理的消息：先回一个「正在处理…」的流式气泡（working）。
 * - 这一轮结束、离收到不到 9 分钟：把气泡改成最终回复并结束；企微拒了（过期等）就主动发。
 * - 到 9 分钟还没结束：先把气泡收尾（不然一直转圈，YOS 7348dd8），结果出来后主动发（YOS ff5c1f0）。
 * - 中途插进来的几条各有一个气泡，回复只回最后一条：前面的气泡跟着收尾。
 * - 渠道重启后不知道 req_id 了：主动发。
 * 主动发要对方先给机器人发过消息（企微的规定）；主人私聊推送、审批也是主动发。
 *
 * 发文件：分片上传临时素材（aibot_upload_media_init → chunk × N → finish，拿到 media_id），再主动发
 * 一条图片 / 文件消息。不走被动回复：那条消息的 req_id 已经用来结束气泡了，YOS 生产验证过的也是主动发。
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { approvalText, CARD_ANSWER_MS, createChannel, createInboundQueue, within, type ChannelMessage, type ChannelOptions, type Target } from "@retinuum/channel";
import { downloadMedia } from "./media.ts";
import { parseBody } from "./parse.ts";
import { WecomError, type WecomFrame, type WecomSocket } from "./socket.ts";

export interface WecomConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerId" | "ownerHint"> {
  socket: Pick<WecomSocket, "request">;
  botId: string;
  /** 主人在企微里的 userid（机器人看到的那个；没设时私聊机器人它会告诉你）。 */
  ownerUserId?: string;
  fetch?: typeof fetch;
  /** 回复窗口：收到消息多久内还能用流式气泡回，默认 9 分钟（企微上限 10 分钟）。 */
  replyWindowMs?: number;
  /** 一条消息的附件合计最多多少字节（默认 30MB）。 */
  maxMediaBytes?: number;
}

/** 一段最多多少字：流式和 markdown 都是最多 20480 字节，一个 UTF-16 单元最多 3 字节。 */
export const WECOM_MAX_TEXT = 6000;
export const WORKING_TEXT = "正在处理…";
export const CLOSED_NOTE = "（处理时间较长，结果好了另外发）";
export const MERGED_NOTE = "（和后面的消息一起回复）";
/** 只有文件、没有文字的一轮：气泡收尾成这句。 */
export const FILES_NOTE = "（文件见下）";
/** 这一轮没有要回的：气泡收尾成这句（不等 9 分钟）。 */
export const NO_REPLY_NOTE = "（没有回复）";
/** 上传分片：每片最多 512KB（base64 前），最多 100 片（官方 SDK）。 */
const CHUNK = 512 * 1024;
/** 企微临时素材的上限：图片 10MB（jpg/png），文件 20MB；都要大于 5 字节。 */
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
/** 记住多少个会话是单聊还是群（最久没动静的先忘）。 */
export const MAX_CHATS = 1000;

const ID = /^[\w.@-]{1,128}$/;
/** 消息 id 不是字母数字的（企微有的 msgid 带 / + =）：换成它的哈希，去重照样认。 */
const safeId = (id: string) => (ID.test(id) ? id : `h${createHash("sha256").update(id).digest("hex").slice(0, 40)}`);

interface Inbound {
  reqId: string;
  at: number;
  conversation: string;
  streamId?: string;
  closed?: boolean;
  timer?: NodeJS.Timeout;
}

export function createWecomConnector(o: WecomConnectorOptions) {
  const { socket } = o;
  const log = o.log ?? (() => {});
  const windowMs = o.replyWindowMs ?? 9 * 60_000;
  const inbound = new Map<string, Inbound>();
  const chatTypes = new Map<string, 1 | 2>();

  const fresh = (e: Inbound | undefined): e is Inbound => !!e && !e.closed && Date.now() - e.at < windowMs;
  const stream = (e: Inbound, content: string, finish: boolean) =>
    socket.request("aibot_respond_msg", { msgtype: "stream", stream: { id: (e.streamId ??= `s${randomUUID().replace(/-/g, "")}`), finish, content } }, e.reqId);
  // chat_type 1 单聊 2 群；不给时企微先按群找（官方文档建议写上，YOS 没写）
  const send = (chatid: string, body: object) => {
    const t = chatid === o.ownerUserId ? 1 : chatTypes.get(chatid);
    return socket.request("aibot_send_msg", { chatid, ...(t ? { chat_type: t } : {}), ...body });
  };
  const markdown = (chatid: string, content: string) => send(chatid, { msgtype: "markdown", markdown: { content } });
  const forget = (key: string, e: Inbound) => {
    clearTimeout(e.timer);
    inbound.delete(key);
  };
  /** 收尾一个还在转的气泡（失败只记一笔：气泡 10 分钟后企微自己会结束）。 */
  const close = (e: Inbound, note: string) => {
    e.closed = true;
    clearTimeout(e.timer);
    return stream(e, note, true).then(
      () => {},
      (err) => log(`气泡收尾失败：${err instanceof Error ? err.message : err}`),
    );
  };

  /** 回到这条消息时：从表里拿掉它，同一会话里它之前还在转的气泡（中途插进来的几条）收尾。返回这条。 */
  async function settle(to: Target): Promise<Inbound | undefined> {
    const key = to.messageId ? `${to.conversation}:${to.messageId}` : "";
    const e = inbound.get(key);
    if (!e) return undefined;
    forget(key, e);
    if (fresh(e))
      for (const [k, x] of inbound)
        if (x.conversation === e.conversation && x.streamId && !x.closed && x.at <= e.at) {
          forget(k, x);
          await close(x, MERGED_NOTE);
        }
    return e;
  }

  /** 上传一个本地文件，主动发到会话（图片按图片发，其余按文件发）。不重试：超时、断线时不知道发没发出去。 */
  async function sendFile(to: Target | "owner", path: string) {
    const chatid = to === "owner" ? o.ownerUserId : to.conversation;
    if (!chatid) throw new Error("企微发文件：还没设置主人");
    const name = basename(path);
    const { size } = await stat(path);
    if (size <= 5) throw new Error(`企微发不了 ${name}：文件太小（企微要求大于 5 字节）`);
    if (size > MAX_FILE) throw new Error(`企微发不了 ${name}：超过 20MB`);
    const type = [".jpg", ".jpeg", ".png"].includes(extname(name).toLowerCase()) && size <= MAX_IMAGE ? "image" : "file";
    // 只有文件、没有文字的一轮：公共层不调 reply，气泡还在转，这里收尾
    if (to !== "owner") {
      const e = await settle(to);
      if (fresh(e) && e.streamId) await close(e, FILES_NOTE);
    }
    const data = await readFile(path);
    const chunks = Math.ceil(data.length / CHUNK);
    const init = await socket.request("aibot_upload_media_init", { type, filename: name, total_size: data.length, total_chunks: chunks, md5: createHash("md5").update(data).digest("hex") });
    const upload_id = init.body?.upload_id;
    if (!upload_id) throw new Error(`企微上传 ${name}：没拿到 upload_id`);
    // 一片一片传（官方 SDK 注释：并发多了企微会报 system error）；chunk_index 从 0 起（YOS 10-07 踩过官方注释写错的坑）
    for (let i = 0; i < chunks; i++)
      await socket.request("aibot_upload_media_chunk", { upload_id, chunk_index: i, base64_data: data.subarray(i * CHUNK, (i + 1) * CHUNK).toString("base64") });
    const media_id = (await socket.request("aibot_upload_media_finish", { upload_id })).body?.media_id;
    if (!media_id) throw new Error(`企微上传 ${name}：没拿到 media_id`);
    await send(chatid, { msgtype: type, [type]: { media_id } });
  }

  async function reply(to: Target, text: string) {
    const e = await settle(to);
    if (fresh(e)) {
      try {
        await stream(e, text, true);
        return;
      } catch (err) {
        // 企微明确拒了（过期之类）：主动发。超时、断线不知道发没发出去，不重发
        if (!(err instanceof WecomError)) throw err;
        log(`回复被拒，改主动发：${err.message}`);
      }
    }
    await markdown(to.conversation, text);
  }

  const make = () => createChannel({
    ...o,
    name: "wecom",
    ownerId: o.ownerUserId,
    ownerHint: (id) => `还没设置主人。是你的话，把 WECOM_OWNER_USERID 设成 ${id} 后重启企微连接器。`,
    out: {
      maxText: WECOM_MAX_TEXT,
      reply,
      sendFile,
      async noReply(to) {
        const e = await settle(to);
        if (fresh(e) && e.streamId) await close(e, NO_REPLY_NOTE);
      },
      async toOwner(text) {
        await markdown(o.ownerUserId!, text);
      },
      async approvalCard(a, how) {
        // 详情发一条 markdown（卡片的字段放不下写文件的整段内容），按钮另一张卡；卡片发不出去时文字照样能批
        await markdown(o.ownerUserId!, `需要你确认 #${a.n}\n${approvalText(a)}\n${how}`);
        const key = (c: string) => `rt_approve:${a.n}:${c}`;
        await send(o.ownerUserId!, {
          msgtype: "template_card",
          template_card: {
            card_type: "button_interaction",
            main_title: { title: `需要你确认 #${a.n}`, desc: a.name },
            task_id: `rt_${a.n}_${randomUUID().slice(0, 8)}`,
            button_list: [
              { text: "允许这次", key: key("once") },
              { text: "以后都允许", key: key("always") },
              { text: "拒绝", key: key("deny"), style: 2 },
            ],
          },
        }).catch((err) => log(`审批卡片没发出去（回文字也能批）：${err instanceof Error ? err.message : err}`));
        return undefined;
      },
      async working(to) {
        const key = `${to.conversation}:${to.messageId}`;
        const e = inbound.get(key);
        if (!fresh(e) || e.streamId) return;
        const sent = stream(e, WORKING_TEXT, false);
        // 到 9 分钟还没回：先收尾，结果出来后主动发
        e.timer = setTimeout(() => void close(e, CLOSED_NOTE), Math.max(0, e.at + windowMs - Date.now()));
        e.timer.unref?.();
        await sent;
      },
    },
  });
  let channel = make();
  let started = false;
  let restarting = Promise.resolve();

  /**
   * 长连接连上（第一次和每次重连）时调：开始听家里的事件，补发没发出去的回复和审批卡。
   * 再调时换一个新的公共渠道：它只在创建时看「是不是第一次开这个渠道」，第一次开的那个进程里
   * 重新 start 会把断线期间没发出去的当成旧的跳过。
   */
  function start(): Promise<void> {
    if (!started) {
      started = true;
      channel.start();
      return Promise.resolve();
    }
    return (restarting = restarting.then(async () => {
      await channel.stop();
      channel = make();
      channel.start();
    }));
  }

  function files(media: ReturnType<typeof parseBody>["media"]): NonNullable<ChannelMessage["files"]> {
    // 公共层决定收这条之后才下载（它一个一个调 save）；合计不超过 maxMediaBytes（都在内存里）。
    // 真实文件名只在下载的响应头里：save 返回它，公共层改名
    let left = o.maxMediaBytes ?? 30 * 1024 * 1024;
    return media.map((x) => ({
      name: x.name,
      kind: x.kind,
      async save(dest: string) {
        if (left <= 0) throw new Error("这条消息的附件合计太大");
        const got = await downloadMedia(x.url, x.aeskey, { fetch: o.fetch, maxBytes: left });
        left -= got.data.length;
        await writeFile(dest, got.data, { flag: "wx", mode: 0o600 });
        return !got.filename ? undefined : x.name.startsWith("quote-") ? `quote-${got.filename}` : got.filename;
      },
    }));
  }

  /** 卡片按钮：只有主人点的算；答完把卡片改成结果（要在 5 秒内用这次事件的 req_id 改）。 */
  async function onCardEvent(f: WecomFrame) {
    const ev = f.body?.event ?? {};
    const key = String(ev.event_key ?? ev.template_card_event?.event_key ?? "");
    const task = String(ev.task_id ?? ev.template_card_event?.task_id ?? "");
    const m = /^rt_approve:(\d+):(once|always|deny)$/.exec(key);
    if (!m) return;
    const answering = channel.answer(Number(m[1]), m[2] as "once" | "always" | "deny", String(f.body?.from?.userid ?? ""));
    const r = await within(answering, CARD_ANSWER_MS);
    if (r?.text === "只有主人能批") return;
    // 网关慢：先把卡改成「处理中」（过了 5 秒就改不了了），结果出来后私聊告诉主人
    if (!r) void answering.then((late) => markdown(o.ownerUserId!, `#${m[1]}：${late.text}`)).catch(() => {});
    await socket.request(
      "aibot_respond_update_msg",
      { response_type: "update_template_card", template_card: { card_type: "text_notice", main_title: { title: `需要你确认 #${m[1]}`, desc: r ? r.text : "处理中…" }, task_id: task } },
      f.headers.req_id,
    );
  }

  /** 长连接推来的一帧（消息或事件）。消息先落盘（返回前就写好了），交给网关失败的下次启动再投。 */
  function onFrame(f: WecomFrame): Promise<void> {
    if (f.cmd === "aibot_event_callback") {
      // 卡片按钮要在 5 秒内改卡，过后重放没有意义：不落盘
      return f.body?.event?.eventtype === "template_card_event" ? onCardEvent(f) : Promise.resolve();
    }
    if (f.cmd !== "aibot_msg_callback") return Promise.resolve();
    const id = f.body?.msgid ? String(f.body.msgid) : "";
    return id ? queue.accept(id, { f, at: Date.now() }) : handle({ f, at: Date.now() });
  }

  /** 一条消息（at：收到的时间，重放时是原来的，过了回复窗口就不用它的 req_id）。 */
  async function handle({ f, at }: { f: WecomFrame; at: number }): Promise<void> {
    const b = f.body ?? {};
    const reqId = f.headers?.req_id;
    const from = String(b.from?.userid ?? "");
    const rawId = String(b.msgid ?? "");
    if (!reqId || !from || !rawId) return;
    if (from === o.botId) return; // 自己发的不处理
    const group = b.chattype === "group";
    // 私聊的回调没有 chatid：会话就是对方的 userid（主动发时 chatid 也填 userid）
    const conversation = group ? String(b.chatid ?? "") : from;
    if (!ID.test(conversation)) return;
    const messageId = safeId(rawId);
    const p = parseBody(b);
    if (!p.text && !p.quote && !p.media.length) return;

    const now = Date.now();
    for (const [k, x] of inbound) if (now - x.at > windowMs + 60_000) forget(k, x);
    const key = `${conversation}:${messageId}`;
    // 平台重推的同一条：留第一次的 req_id（那边可能已经开了气泡）
    if (!inbound.has(key)) inbound.set(key, { reqId, at, conversation });
    chatTypes.delete(conversation); // 重新放到最后：最久没动静的先被挤掉
    if (chatTypes.size >= MAX_CHATS) chatTypes.delete(chatTypes.keys().next().value!);
    chatTypes.set(conversation, group ? 2 : 1);

    await channel.receive({
      conversation,
      messageId,
      sender: from,
      group,
      // 群里只有 @ 了机器人的消息才会推过来
      mentioned: group,
      // 只引用、没写字（YOS：纯引用不能丢）：公共层没有正文就不投，补一句
      text: p.text || (p.quote ? "[引用了一条消息]" : ""),
      quote: p.quote,
      files: files(p.media),
    });
  }

  const queue = createInboundQueue<{ f: WecomFrame; at: number }>({ data: o.data, name: "wecom", handle, log });

  return {
    onFrame,
    /** 长连接连上（第一次和每次重连）时调：补发没发出去的回复和审批卡，上次没交给网关的消息再投一遍。 */
    async start() {
      await start();
      await queue.replay();
    },
    async stop() {
      for (const x of inbound.values()) clearTimeout(x.timer);
      await restarting;
      await channel.stop();
    },
  };
}
