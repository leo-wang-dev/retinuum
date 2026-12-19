/**
 * 连网关（主人身份）：hello → ready；断了 2 秒后重连（令牌被拒 4003 不重连）。
 * call() 发请求等回复；on() 收 home 事件；在等的审批随 ready / 事件更新。和控制台的 gateway() 一样。
 */
import { PROTOCOL, type Approval, type HomeEvent, type Ready, type ServerMsg } from "./protocol";

export interface GatewayState {
  ready?: Ready;
  pending: Approval[];
  online: boolean;
  /** 令牌不对或被吊销：要重新配对。 */
  unauthorized?: boolean;
  /** 网关的协议版本和 App 的不一样。 */
  mismatch?: boolean;
}

export interface Gateway {
  call(msg: Record<string, unknown>): Promise<unknown>;
  on(fn: (e: HomeEvent) => void): () => void;
  close(): void;
}

type WsCtor = new (url: string) => WebSocket;

export function connect(url: string, token: string, onState: (s: GatewayState) => void, Ws: WsCtor = WebSocket): Gateway {
  let ws: WebSocket;
  let id = 0;
  let closed = false;
  let state: GatewayState = { pending: [], online: false };
  const set = (p: Partial<GatewayState>) => onState((state = { ...state, ...p }));
  const waiting = new Map<number, { ok(v: unknown): void; fail(e: Error): void }>();
  const listeners = new Set<(e: HomeEvent) => void>();
  const open = () => {
    ws = new Ws(url);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token }));
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as ServerMsg;
      if (msg.type === "ready") set({ ready: msg, pending: msg.pending, online: true, mismatch: msg.protocol !== PROTOCOL });
      else if (msg.type === "home") {
        const e = msg.event;
        if (e.type === "approval") set({ pending: [...state.pending.filter((a) => a.n !== e.approval.n), e.approval] });
        if (e.type === "event" && e.event.type === "approval/answered") {
          const seq = e.event.requestSeq;
          set({ pending: state.pending.filter((a) => !(a.key.persona === e.key.persona && a.key.thread === e.key.thread && a.seq === seq)) });
        }
        for (const f of listeners) f(e);
      } else if (msg.type === "reply") {
        const w = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (state.ready) set({ ready: { ...state.ready, personas: msg.personas } });
        if (msg.ok) w?.ok(msg.value);
        else w?.fail(new Error(msg.error));
      }
    };
    ws.onclose = (e) => {
      for (const w of waiting.values()) w.fail(new Error("和网关的连接断了"));
      waiting.clear();
      if (e.code === 4003) return set({ online: false, unauthorized: true });
      set({ online: false });
      if (!closed) setTimeout(() => !closed && open(), 2000);
    };
  };
  open();
  return {
    call: (msg) =>
      new Promise((ok, fail) => {
        if (ws.readyState !== 1) return fail(new Error("还没连上网关"));
        const n = ++id;
        waiting.set(n, { ok, fail });
        ws.send(JSON.stringify({ ...msg, id: n }));
      }),
    on: (f) => (listeners.add(f), () => void listeners.delete(f)),
    close: () => ((closed = true), ws.close()),
  };
}
