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
import { resolve } from "node:path";
import { gatewayToken } from "./boot.ts";
import { keepTurn, type AnswerResult, type Approval, type Home, type HomeEvent, type TurnDone } from "./index.ts";

export type ClientMsg =
  | { type: "hello"; token: string }
  | { id: number; type: "send"; key: ThreadKey; text: string; opts?: SendOptions }
  | { id: number; type: "answer"; key: ThreadKey; seq: number; choice: "once" | "always" | "deny" }
  | { id: number; type: "abort"; key: ThreadKey }
  | { id: number; type: "new-persona"; persona: string; instructions: string };

export type ServerMsg =
  | { type: "ready"; owner: ThreadKey["trust"]; personas: Persona[]; pending: Approval[]; recent: TurnDone[]; memory: boolean; sandbox: boolean; data?: string }
  | { type: "home"; event: HomeEvent }
  /** 每条回复都带上最新的分身列表：分身随时可能被模型写出来，客户端据此更新。 */
  | { type: "reply"; id: number; ok: true; value?: unknown; personas: Persona[] }
  | { type: "reply"; id: number; ok: false; error: string; personas: Persona[] };

const isKey = (k: unknown): k is ThreadKey => {
  const x = k as ThreadKey;
  return !!x && typeof x.persona === "string" && typeof x.thread === "string" && !!x.trust && typeof x.trust.kind === "string" && typeof x.trust.id === "string";
};
// 按字节比：字符数一样、字节数不一样（非 ASCII）时 timingSafeEqual 会抛错（12-19 整体审查：一个连接就能把网关打崩）
const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
/** 客户端落后太多（不读、被挂起）：先不给它发流式片段，再多就断开它，网关的内存不跟着涨。 */
const SKIP_DELTAS_BYTES = 1 << 20;
const DROP_CLIENT_BYTES = 32 << 20;

export async function serveGateway(home: Home, o: { token: string; port?: number; host?: string }): Promise<{ port: number; close(): Promise<void> }> {
  const wss = new WebSocketServer({ host: o.host ?? "127.0.0.1", port: o.port ?? 0, maxPayload: 1 << 20 });
  await new Promise<void>((ok, fail) => wss.once("listening", ok).once("error", fail));
  const send = (ws: WsSocket, m: ServerMsg) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > DROP_CLIENT_BYTES) return ws.terminate();
    if (ws.bufferedAmount > SKIP_DELTAS_BYTES && m.type === "home" && m.event.type === "delta") return;
    ws.send(JSON.stringify(m));
  };
  // 心跳：30 秒没回 pong 的连接（对面死了、网络半开）断掉
  const alive = new WeakMap<WsSocket, boolean>();
  const beat = setInterval(() => {
    for (const c of wss.clients) {
      if (alive.get(c) === false) {
        c.terminate();
        continue;
      }
      alive.set(c, false);
      c.ping();
    }
  }, 30_000);
  beat.unref();

  wss.on("connection", (ws) => {
    let unsub: (() => void) | undefined;
    alive.set(ws, true);
    ws.on("pong", () => alive.set(ws, true));
    // 连上来 5 秒内不报口令就断
    const timer = setTimeout(() => ws.close(4001, "hello timeout"), 5000);
    ws.on("close", () => {
      clearTimeout(timer);
      unsub?.();
    });
    ws.on("message", (raw) => void handle(raw).catch(() => ws.close(4000, "bad message"))); // 处理里任何错都只断这一个连接，不打崩网关
    const handle = async (raw: unknown) => {
      let m: ClientMsg;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return ws.close(4000, "bad json");
      }
      if (!m || typeof m !== "object") return ws.close(4000, "bad message");
      if (!unsub) {
        if (m.type !== "hello" || typeof m.token !== "string" || !sameToken(m.token, o.token)) return ws.close(4003, "bad token");
        clearTimeout(timer);
        unsub = home.subscribe((event) => send(ws, { type: "home", event }));
        send(ws, { type: "ready", owner: home.ownerDm("main").trust, personas: home.personas(), pending: home.pending(), recent: home.recentTurns(), data: home.dataDir, memory: home.memory, sandbox: home.sandbox });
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
          reply({ ok: true, value: await home.answerAsync(m.key, m.seq, m.choice) });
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
    };
  });

  return {
    port: (wss.address() as { port: number }).port,
    close: () =>
      new Promise<void>((ok) => {
        clearInterval(beat);
        for (const c of wss.clients) c.terminate();
        wss.close(() => ok());
      }),
  };
}

/** 客户端：连上网关，拿到一个和本地 Home 一样用的对象（stop 只断开连接，不停网关）。 */
/**
 * 连网关；连不上时每 2 秒再试，最多等 waitMs（默认 0：不等）。渠道进程用：网关重启的那几十秒里别急着退出
 * （退得太快，守护进程连续拉起几次失败后会放弃）。
 */
export async function connectGatewayWaiting(url: string, token: string, opts: { onClose?: (why: string) => void; waitMs?: number; log?: (s: string) => void } = {}): Promise<Home> {
  const end = Date.now() + (opts.waitMs ?? 0);
  for (let i = 0; ; i++) {
    try {
      return await connectGateway(url, token, opts);
    } catch (err) {
      if (Date.now() >= end || /4003|bad token/.test(String(err))) throw err;
      if (i === 0) opts.log?.(`网关还没起来，等它（最多 ${Math.round((opts.waitMs ?? 0) / 1000)} 秒）…`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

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
          keepTurn(recent, e.turn);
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
      // 断了以后 send 会悄悄丢掉：直接报错，不让调用方永远等
      if (ws.readyState !== ws.OPEN) return fail(new Error("和网关的连接断了"));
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
      // 按本地的「在等」判断（接口是同步的）；答了就先从本地去掉，同一张卡再点会说已经处理过
      const i = pending.findIndex((a) => a.key.persona === key.persona && a.key.thread === key.thread && a.seq === seq);
      if (i < 0 || ws.readyState !== ws.OPEN) return false;
      pending.splice(i, 1);
      void call({ type: "answer", key, seq, choice }).catch(() => {});
      return true;
    },
    answerAsync: async (key, seq, choice) => (await call({ type: "answer", key, seq, choice })) as AnswerResult,
    abort: async (key) => void (await call({ type: "abort", key })),
    pending: () => [...pending],
    recentTurns: () => [...recent],
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    memory: ready.memory,
    sandbox: ready.sandbox,
    dataDir: ready.data,
    async stop() {
      ws.close();
    },
  };
}

/**
 * 渠道进程连网关：口令从 --data 读（不生成），网关没起来就等它（默认 2 分钟），连上后核对 --data 和网关是同一个目录
 * （不一致时附件和渠道记录会存到别处）。断开时调 onClose（渠道据此退出，交给守护进程重启）。
 */
export async function connectChannel(url: string, data: string, o: { onClose?: (why: string) => void; waitMs?: number; log?: (s: string) => void } = {}): Promise<Home> {
  const home = await connectGatewayWaiting(url, gatewayToken(data, { create: false }), { waitMs: 120_000, ...o });
  if (home.dataDir && resolve(home.dataDir) !== resolve(data)) {
    await home.stop();
    throw new Error(`--data ${resolve(data)} 和网关的数据目录 ${home.dataDir} 不一样：渠道要用网关的那个`);
  }
  return home;
}
