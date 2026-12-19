/**
 * ACP 桥：编辑器（Zed 等）拉起的 stdio 进程，用 adapter 令牌连网关，把分身当成一个 ACP Agent。
 * 一个 ACP 会话 = 一条线 <前缀><8 位随机>（主人域、算事件、沾染，网关按令牌的范围定）。
 * 只收文字；分身的流式文字 → agent_message_chunk，工具调用 → tool_call / tool_call_update。
 * 审批不转给编辑器：adapter 不能答审批（网关不让），只告诉编辑器「在等主人在他的渠道里批」。
 */
import { randomUUID } from "node:crypto";
import { agent, methods, PROTOCOL_VERSION, RequestError, type AgentApp, type SessionUpdate, type StopReason } from "@agentclientprotocol/sdk";
import type { GatewayHome, HomeEvent, TurnDone } from "@retinuum/home";

interface Session {
  persona: string;
  thread: string;
  cwd: string;
  /** 正在跑的 prompt：叫停时用。 */
  active?: { cancelled: boolean; done: Promise<TurnDone | undefined>; finish(t?: TurnDone): void };
  /** 叫停时还没开始的那条：它的轮还会来（不是主人原话的件，叫停后收件箱照常处理），等它结束才投下一条。 */
  leftover?: Promise<void>;
}

export function createAcpBridge(home: GatewayHome, o: { log?: (s: string) => void } = {}): AgentApp {
  const log = o.log ?? (() => {});
  if (!home.scope) throw new Error("要用 adapter 令牌（pnpm gateway clients add <名字> --prefix acp-<名字>- --trust owner）");
  const prefix = home.scope.threadPrefix;
  const sessions = new Map<string, Session>();
  const keyOf = (s: Session) => ({ persona: s.persona, thread: s.thread, trust: home.ownerDm(s.persona).trust });

  return agent({ name: "retinuum" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "retinuum", version: "0.0.0" },
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      if (params.mcpServers?.length) log(`会话带了 ${params.mcpServers.length} 个 MCP 服务器：不接（分身用自己的工具）`);
      const thread = `${prefix}${randomUUID().slice(0, 8)}`;
      sessions.set(thread, { persona: "main", thread, cwd: params.cwd });
      log(`新会话 ${thread}（编辑器目录 ${params.cwd}，只记下，不改分身的工作目录）`);
      return { sessionId: thread };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.invalidParams(undefined, `没有这个会话：${params.sessionId}`);
      if (s.active) throw RequestError.invalidRequest(undefined, "这个会话上一条还没做完");
      if (params.prompt.some((b) => b.type !== "text")) throw RequestError.invalidParams(undefined, "只收文字");
      const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      // 上一条叫停时还没开始：它的轮一出动静就再叫停一次，等它结束（最多 30 秒）再投这一条，不然它的流式输出会混进这一条。
      // 主人原话（--as-owner）的件叫停后收件箱留着等下一条、和它合成一轮，等不到它单独结束：不等（已知缺口，见决策文档）
      const left = s.leftover;
      if (left && !home.scope?.asOwner) {
        const off = home.subscribe((e) => {
          if (e.type !== "turn-done" && "key" in e && e.key?.thread === s.thread) void home.abort(keyOf(s)).catch(() => {});
        });
        await home.abort(keyOf(s)).catch(() => {});
        await Promise.race([left, new Promise((r) => setTimeout(r, 30_000).unref())]).finally(off);
      }
      s.leftover = undefined;

      // 通知按顺序发完再回 prompt 的结果
      let chain = Promise.resolve();
      const emit = (update: SessionUpdate) => {
        chain = chain.then(() => client.notify(methods.client.session.update, { sessionId: s.thread, update })).catch((err) => log(`发 session/update 失败：${err}`));
      };
      let streamed = "";
      const msgId = randomUUID();
      const full = `${home.client}:${msgId}`;
      let finish!: (t?: TurnDone) => void;
      const done = new Promise<TurnDone | undefined>((ok) => (finish = ok));
      const active = { cancelled: false, done, finish };
      let ended!: () => void;
      const turnEnded = new Promise<void>((ok) => (ended = ok));
      const offEnd = home.subscribe((e) => e.type === "turn-done" && e.turn.msgIds.includes(full) && (offEnd(), ended()));
      const unsub = home.subscribe((e: HomeEvent) => {
        if (e.type === "turn-done") return e.turn.msgIds.includes(full) && finish(e.turn);
        if (e.type === "notice") {
          if (e.key?.thread !== s.thread) return;
          const n = /#(\d+)/.exec(e.text)?.[1];
          return emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n（这一步在等主人在他的渠道里批${n ? ` #${n}` : ""}）\n` } });
        }
        if (!("key" in e) || e.key.thread !== s.thread) return;
        if (e.type === "delta" && e.delta.kind === "text") {
          streamed += e.delta.delta;
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: e.delta.delta } });
        } else if (e.type === "event" && e.event.type === "tool/call") {
          emit({ sessionUpdate: "tool_call", toolCallId: e.event.callId, title: e.event.name, kind: "other", status: "in_progress", rawInput: e.event.args });
        } else if (e.type === "event" && e.event.type === "tool/result") {
          const content = e.event.content.flatMap((c) => (c.type === "text" ? [{ type: "content" as const, content: { type: "text" as const, text: c.text } }] : []));
          emit({ sessionUpdate: "tool_call_update", toolCallId: e.event.callId, status: e.event.isError ? "failed" : "completed", content });
        }
      });
      s.active = active;
      try {
        await home.send(keyOf(s), text, { msgId });
        const t = await active.done;
        if (!t) s.leftover = turnEnded; // 叫停后 3 秒还没等到它的轮：它还排着，下一条要先等它
        // 模型没流式输出（或只流了前几步）时，把最后的回答补上
        if (t?.text && !streamed.endsWith(t.text)) emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t.text } });
        if (t?.files.length) emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n附件：${t.files.join("、")}` } });
        await chain;
        const stopReason: StopReason = active.cancelled || t?.stop === "aborted" ? "cancelled" : "end_turn";
        return { stopReason };
      } finally {
        unsub();
        if (s.leftover !== turnEnded) offEnd();
        s.active = undefined;
      }
    })
    .onNotification(methods.agent.session.cancel, async ({ params }) => {
      const s = sessions.get(params.sessionId);
      const a = s?.active;
      if (!s || !a) return;
      a.cancelled = true;
      await home.abort(keyOf(s)).catch((err) => log(`叫停失败：${err}`));
      // 还在收件箱里没开始的那条，叫停不会有 turn-done：最多等 3 秒就按取消结束
      setTimeout(() => a.finish(), 3000).unref();
    });
}
