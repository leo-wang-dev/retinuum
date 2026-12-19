/**
 * 网关：把一个常驻的 Home 经 WebSocket 给客户端（终端、渠道连接器）用。
 * 协议就是 Home 的几个动作和事件流，JSON 一条一帧：
 * - 客户端第一帧 {type:"hello", token}；口令不对就断开。
 * - 之后发 {id, type:"send"|"answer"|"abort"|"new-persona", …}，每条回一个 {type:"reply", id, ok, …}。
 * - 服务端推 {type:"ready", …}（连上时：分身、在等的审批）和 {type:"home", event}（Home 的每个事件）。
 * 拿到口令的就是主人这边的程序（终端、主人自己的渠道连接器），可以替任何线投消息：默认只听本机。
 */
import { timingSafeEqual } from "node:crypto";
import type { ThreadKey } from "@retinuum/core";
import type { SendOptions } from "@retinuum/loop";
import type { Persona } from "@retinuum/persona";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { Approval, Home, HomeEvent, TurnDone } from "./index.ts";

export type ClientMsg =
  | { type: "hello"; token: string }
  | { id: number; type: "send"; key: ThreadKey; text: string; opts?: SendOptions }
  | { id: number; type: "answer"; key: ThreadKey; seq: number; choice: "once" | "always" | "deny" }
  | { id: number; type: "abort"; key: ThreadKey }
  | { id: number; type: "new-persona"; persona: string; instructions: string };

export type ServerMsg =
  | { type: "ready"; owner: ThreadKey["trust"]; personas: Persona[]; pending: Approval[]; recent: TurnDone[]; memory: boolean; sandbox: boolean }
  | { type: "home"; event: HomeEvent }
  /** 每条回复都带上最新的分身列表：分身随时可能被模型写出来，客户端据此更新。 */
  | { type: "reply"; id: number; ok: true; value?: unknown; personas: Persona[] }
  | { type: "reply"; id: number; ok: false; error: string; personas: Persona[] };

const isKey = (k: unknown): k is ThreadKey => {
  const x = k as ThreadKey;
  return !!x && typeof x.persona === "string" && typeof x.thread === "string" && !!x.trust && typeof x.trust.kind === "string" && typeof x.trust.id === "string";
};
const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function serveGateway(home: Home, o: { token: string; port?: number; host?: string }): Promise<{ port: number; close(): Promise<void> }> {
  const wss = new WebSocketServer({ host: o.host ?? "127.0.0.1", port: o.port ?? 0, maxPayload: 1 << 20 });
  await new Promise<void>((ok, fail) => wss.once("listening", ok).once("error", fail));
  const send = (ws: WsSocket, m: ServerMsg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));

  wss.on("connection", (ws) => {
    let unsub: (() => void) | undefined;
    // 连上来 5 秒内不报口令就断
    const timer = setTimeout(() => ws.close(4001, "hello timeout"), 5000);
    ws.on("close", () => {
      clearTimeout(timer);
      unsub?.();
    });
    ws.on("message", async (raw) => {
      let m: ClientMsg;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return ws.close(4000, "bad json");
      }
      if (!unsub) {
        if (m.type !== "hello" || typeof m.token !== "string" || !sameToken(m.token, o.token)) return ws.close(4003, "bad token");
        clearTimeout(timer);
        unsub = home.subscribe((event) => send(ws, { type: "home", event }));
        send(ws, { type: "ready", owner: home.ownerDm("main").trust, personas: home.personas(), pending: home.pending(), recent: home.recentTurns(), memory: home.memory, sandbox: home.sandbox });
        return;
      }
      if (m.type === "hello" || typeof m.id !== "number") return;
      const reply = (r: { ok: true; value?: unknown } | { ok: false; error: string }) => send(ws, { type: "reply", id: m.id, ...r, personas: home.personas() } as ServerMsg);
      try {
        if (m.type === "send") {
          if (!isKey(m.key) || typeof m.text !== "string") throw new Error("send 要 key 和 text");
          reply({ ok: true, value: await home.send(m.key, m.text, m.opts) });
        } else if (m.type === "answer") {
          if (!isKey(m.key) || typeof m.seq !== "number" || !["once", "always", "deny"].includes(m.choice)) throw new Error("answer 要 key、seq、choice");
          reply({ ok: true, value: home.answer(m.key, m.seq, m.choice) });
        } else if (m.type === "abort") {
          if (!isKey(m.key)) throw new Error("abort 要 key");
          await home.abort(m.key);
          reply({ ok: true });
        } else if (m.type === "new-persona") {
          if (typeof m.persona !== "string" || typeof m.instructions !== "string") throw new Error("new-persona 要 persona 和 instructions");
          await home.newPersona(m.persona, m.instructions);
          reply({ ok: true });
        } else throw new Error(`不认识的 type ${(m as { type: string }).type}`);
      } catch (err) {
        reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  return {
    port: (wss.address() as { port: number }).port,
    close: () =>
      new Promise<void>((ok) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => ok());
      }),
  };
}

/** 客户端：连上网关，拿到一个和本地 Home 一样用的对象（stop 只断开连接，不停网关）。 */
export async function connectGateway(url: string, token: string, opts: { onClose?: (why: string) => void } = {}): Promise<Home> {
  const ws = new WebSocket(url);
  const listeners = new Set<(e: HomeEvent) => void>();
  const waiting = new Map<number, { ok(v: unknown): void; fail(e: Error): void }>();
  let next = 0;
  let personas: Persona[] = [];
  let pending: Approval[] = [];
  let recent: TurnDone[] = [];
  let ready!: Extract<ServerMsg, { type: "ready" }>;
  const opened = new Promise<void>((ok, fail) => {
    ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "hello", token } satisfies ClientMsg)));
    ws.addEventListener("error", () => fail(new Error(`连不上网关 ${url}`)));
    ws.addEventListener("close", (e) => {
      fail(new Error(`网关断开了（${e.code} ${e.reason}）`));
      for (const w of waiting.values()) w.fail(new Error("网关断开了"));
      waiting.clear();
      for (const fn of listeners) fn({ type: "notice", text: `和网关的连接断了（${e.code} ${e.reason}）` });
      opts.onClose?.(`${e.code} ${e.reason}`);
    });
    ws.addEventListener("message", (msg) => {
      const m = JSON.parse(String(msg.data)) as ServerMsg;
      if (m.type === "ready") {
        ready = m;
        personas = m.personas;
        pending = m.pending;
        recent = m.recent;
        ok();
      } else if (m.type === "home") {
        const e = m.event;
        if (e.type === "approval") pending.push(e.approval);
        if (e.type === "turn-done") {
          recent.push(e.turn);
          if (recent.length > 200) recent.shift();
        }
        if (e.type === "event" && e.event.type === "approval/answered") {
          const ev = e.event;
          pending = pending.filter((a) => !(a.key.persona === e.key.persona && a.key.thread === e.key.thread && a.seq === ev.requestSeq));
        }
        for (const fn of listeners) fn(e);
      } else if (m.type === "reply") {
        personas = m.personas;
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.ok) w?.ok(m.value);
        else w?.fail(new Error(m.error));
      }
    });
  });
  await opened;
  const call = (m: Record<string, unknown>) =>
    new Promise<unknown>((ok, fail) => {
      const id = ++next;
      waiting.set(id, { ok, fail });
      ws.send(JSON.stringify({ ...m, id }));
    });
  return {
    personas: () => personas,
    ownerDm: (persona) => ({ persona, thread: "owner-dm", trust: ready.owner }),
    newPersona: async (persona, instructions) => void (await call({ type: "new-persona", persona, instructions })),
    send: async (key, text, opts) => (await call({ type: "send", key, text, opts })) as boolean,
    answer(key, seq, choice) {
      void call({ type: "answer", key, seq, choice }).catch(() => {});
      return pending.some((a) => a.key.persona === key.persona && a.key.thread === key.thread && a.seq === seq);
    },
    abort: async (key) => void (await call({ type: "abort", key })),
    pending: () => [...pending],
    recentTurns: () => [...recent],
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    memory: ready.memory,
    sandbox: ready.sandbox,
    async stop() {
      ws.close();
    },
  };
}
