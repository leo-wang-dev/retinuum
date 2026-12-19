/**
 * 企微真号渠道（WorkTool 安卓 RPA，或星云 iPad 协议云设备）：一个真人企微号坐在很多群里。
 * 两种传输只管把回调解析成群消息、把文字发回群；往哪条线、回复、审批都在公共渠道层。
 *
 * 只接群（和 YOS 一样，私聊这一期不回）。比公共渠道层多做的只有「等一会儿再交」：
 * - 有人 @ 之后等 atSettleMs（默认 4 秒），紧跟着发来的图、字一起交（YOS 14ebc3c：常见先 @ 再补图）。
 * - 没 @ 的带附件的消息先留 heldMs（默认 2 分钟）：期间有人 @ 就一起交（「先发图再 @」），
 *   否则按普通群消息交（公共渠道层攒群消息时只留文字，附件会丢）。
 * - smart 群（WORKTOOL_SMART_GROUPS）：每条都交给分身、由它决定回不回（最终回复为空就什么都不发）；
 *   静下来 smartSettleMs（默认 8 秒）才交，从第一条起最多等 smartMaxWaitMs（默认 30 秒）；
 *   主人自己在群里接话时，攒着的作废（分身不插嘴，YOS 418b61b）。
 */
import { createChannel, type ChannelMessage, type ChannelOptions, type Target } from "@retinuum/channel";

/** 一条群消息（传输解析好的）。 */
export interface GroupMessage {
  conversation: string;
  messageId: string;
  sender: string;
  senderName?: string;
  text: string;
  /** 真的 @ 了本号（停机期间积压、事后补收的旧 @ 由传输标成 false）。 */
  mentioned: boolean;
  quote?: string;
  files?: ChannelMessage["files"];
  /** 回复这条时 @ 谁（WorkTool 是昵称，星云是 userId）。 */
  at?: string;
  /** 群名（WorkTool 的回调带着；星云没有）。 */
  groupName?: string;
}

/** 传输要提供的：往群里发一段文字，可选 @ 一个人；能发文件的传输再给 sendFile（WorkTool 没有，见 worktool.ts）。 */
export interface GroupSender {
  send(conversation: string, text: string, at?: string): Promise<void>;
  sendFile?(conversation: string, path: string): Promise<void>;
}

export interface GroupConnectorOptions extends Omit<ChannelOptions, "name" | "out" | "ownerHint" | "push" | "allowVisitors" | "requireMention"> {
  sender: GroupSender;
  /** 每个群都交给分身、由它决定回不回的群。 */
  smartGroups?: string[];
  atSettleMs?: number;
  heldMs?: number;
  smartSettleMs?: number;
  smartMaxWaitMs?: number;
  /** 一段最多多少字（企微单条消息上限约 2000 字）。 */
  maxText?: number;
}

interface GroupState {
  batch: GroupMessage[];
  firstAt: number;
  timer?: NodeJS.Timeout;
  /** 这一批是被 @ 引起的：@ 的那个人。 */
  at?: string;
  mentioned: boolean;
  held: { m: GroupMessage; timer: NodeJS.Timeout }[];
}

export function createGroupConnector(o: GroupConnectorOptions) {
  const log = o.log ?? (() => {});
  const atSettle = o.atSettleMs ?? 4000;
  const heldMs = o.heldMs ?? 120_000;
  const smartSettle = o.smartSettleMs ?? 8000;
  const smartMax = o.smartMaxWaitMs ?? 30_000;
  const smart = new Set(o.smartGroups ?? []);
  const states = new Map<string, GroupState>();
  const chains = new Map<string, Promise<unknown>>();
  // 回复哪条消息时 @ 谁（只在内存里：重启后补发的回复不 @ 人）
  const ats = new Map<string, string>();

  const channel = createChannel({
    ...o,
    name: "worktool",
    push: false, // 不发私聊：推送、审批走别的渠道
    allowVisitors: false,
    out: {
      maxText: o.maxText ?? 2000,
      async reply(to, text) {
        await o.sender.send(to.conversation, text, to.messageId ? ats.get(to.messageId) : undefined);
      },
      async toOwner() {
        throw new Error("企微群渠道不发私聊");
      },
      ...(o.sender.sendFile && {
        async sendFile(to: Target | "owner", path: string) {
          if (to === "owner") throw new Error("企微群渠道不发私聊");
          await o.sender.sendFile!(to.conversation, path);
        },
      }),
    },
  });

  /** 同一个群按到达顺序交给公共渠道层。 */
  const give = (m: GroupMessage, mentioned: boolean) => {
    const next = (chains.get(m.conversation) ?? Promise.resolve())
      .then(() => channel.receive({ ...m, group: true, mentioned }))
      .catch((err) => log(`处理群消息出错：${err instanceof Error ? err.message : err}`));
    chains.set(m.conversation, next);
    return next;
  };

  const stateOf = (c: string) => {
    let s = states.get(c);
    if (!s) states.set(c, (s = { batch: [], firstAt: 0, mentioned: false, held: [] }));
    return s;
  };

  /** 这一批交出去：都算对分身说的（附件跟着走），回复最后一条时 @ 引起这一批的人。 */
  function flush(c: string) {
    const s = stateOf(c);
    clearTimeout(s.timer);
    s.timer = undefined;
    const held = s.held.splice(0);
    for (const h of held) clearTimeout(h.timer);
    const batch = [...held.map((h) => h.m), ...s.batch.splice(0)];
    const last = batch.at(-1);
    if (last && s.at) remember(last.messageId, s.at);
    s.at = undefined;
    s.mentioned = false;
    for (const m of batch) void give(m, true);
  }

  function remember(messageId: string, at: string) {
    ats.set(messageId, at);
    if (ats.size > 1000) ats.delete(ats.keys().next().value!);
  }

  function arm(c: string, ms: number) {
    const s = stateOf(c);
    clearTimeout(s.timer);
    s.timer = setTimeout(() => flush(c), Math.max(0, Math.min(ms, s.firstAt + smartMax - Date.now())));
  }

  /** 传输收到一条群消息。 */
  function accept(m: GroupMessage) {
    const s = stateOf(m.conversation);
    const isSmart = smart.has(m.conversation);
    const isOwner = !!o.ownerId && m.sender === o.ownerId;
    if (isSmart && isOwner && !m.mentioned) {
      // 主人在接话：攒着的不再唤醒分身，按普通群消息交（只留文字）
      clearTimeout(s.timer);
      s.timer = undefined;
      for (const x of s.batch.splice(0)) void give(x, false);
      void give(m, false);
      return;
    }
    const batching = s.batch.length > 0;
    if (!batching && !m.mentioned && !isSmart) {
      if (m.files?.length) {
        // 先留着：等一会儿可能有人 @（先发图再 @）
        const h = { m, timer: setTimeout(() => {
          s.held.splice(s.held.indexOf(h), 1);
          void give(m, false);
        }, heldMs) };
        s.held.push(h);
        return;
      }
      void give(m, false);
      return;
    }
    if (!batching) s.firstAt = Date.now();
    s.batch.push(m);
    if (m.mentioned && !s.mentioned) {
      // 第一个 @：等 atSettle，之后来的不再往后推
      s.mentioned = true;
      s.at = m.at;
      arm(m.conversation, atSettle);
    } else if (!s.mentioned && isSmart) arm(m.conversation, smartSettle); // smart：每条重新计时，封顶 smartMax
  }

  return {
    accept,
    answer: channel.answer,
    start: channel.start,
    async stop() {
      for (const s of states.values()) {
        clearTimeout(s.timer);
        for (const h of s.held) clearTimeout(h.timer);
      }
      await Promise.all(chains.values());
      await channel.stop();
    },
  };
}

export type GroupConnector = ReturnType<typeof createGroupConnector>;
