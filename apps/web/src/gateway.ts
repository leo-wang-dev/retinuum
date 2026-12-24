// 连网关：hello → ready；断了 2 秒后重连。call() 发请求等回复；on() 收 home 事件。
// 令牌放 localStorage；配对链接 /pair#<码> 换成这台设备自己的令牌。
export const PROTOCOL = 2;
export const TOKEN = "retinuum.token";

export interface Key {
  persona: string;
  thread: string;
  trust?: unknown;
}
export interface Approval {
  n: number;
  key: Key;
  seq: number;
  name: string;
  args: unknown;
  reason: string;
}
export interface Ev {
  seq: number;
  ts: string;
  type: string;
  [k: string]: any;
}
export interface Ready {
  protocol: number;
  role: string;
  client: string;
  owner: unknown;
  personas: { id: string; instructions: string }[];
  pending: Approval[];
  recent: { key: Key; text: string }[];
  memory: boolean;
  sandbox: boolean;
}
export type HomeEvent =
  | { type: "turn-done"; turn: { key: Key; text: string } }
  | { type: "approval"; approval: Approval }
  | { type: "event"; key: Key; event: Ev }
  | { type: "delta"; key: Key; delta: { type: string; text?: string } }
  | { type: "notice"; text: string; key?: Key }
  | { type: "resuming"; key: Key };

export interface ConnState {
  ready?: Ready;
  personas?: Ready["personas"];
  offline?: boolean;
  error?: string;
  unauthorized?: boolean;
}

export interface Gateway {
  call<T = any>(msg: object): Promise<T>;
  on(f: (e: HomeEvent) => void): () => void;
  close(): void;
}

export function connect(token: string, onState: (s: ConnState) => void): Gateway {
  let ws: WebSocket;
  let id = 0;
  let closed = false;
  const waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  const listeners = new Set<(e: HomeEvent) => void>();
  const open = () => {
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/`);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token }));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.type === "ready") onState({ ready: msg, offline: false });
      else if (msg.type === "home") for (const f of listeners) f(msg.event);
      else if (msg.type === "reply") {
        const w = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (msg.personas) onState({ personas: msg.personas });
        if (msg.ok) w?.ok(msg.value);
        else w?.fail(new Error(msg.error));
      }
    };
    ws.onclose = (e) => {
      for (const w of waiting.values()) w.fail(new Error("断开了"));
      waiting.clear();
      if (e.code === 4003) return onState({ error: "令牌不对或已被吊销", unauthorized: true });
      onState({ offline: true });
      if (!closed) setTimeout(open, 2000);
    };
  };
  open();
  return {
    call: (msg) =>
      new Promise((ok, fail) => {
        const n = ++id;
        waiting.set(n, { ok, fail });
        if (ws.readyState !== 1) return waiting.delete(n), fail(new Error("还没连上"));
        ws.send(JSON.stringify({ id: n, ...msg }));
      }),
    on: (f) => (listeners.add(f), () => void listeners.delete(f)),
    close: () => ((closed = true), ws.close()),
  };
}

/** 一次性配对码换这台设备的令牌；不成返回错误说明。 */
export async function pair(code: string): Promise<string | undefined> {
  const res = await fetch("/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  if (!res.ok) return (await res.json().catch(() => ({}))).error ?? "配对没成功";
  localStorage.setItem(TOKEN, (await res.json()).token);
}

/** 一组分身的显示名字：重名的后面带上 id，免得分不清。 */
export function namesOf(ps: { id: string; instructions?: string }[]) {
  const n = ps.map(nameOf);
  return Object.fromEntries(ps.map((p, i) => [p.id, n.indexOf(n[i]!) !== n.lastIndexOf(n[i]!) ? `${n[i]}（${p.id}）` : n[i]!]));
}

/** 分身显示的名字：AGENT.md 第一行像个名字（短、不是句子）就用它，否则用 id。 */
export function nameOf(p: { id: string; instructions?: string }) {
  const first = (p.instructions ?? "").split("\n")[0]!.replace(/^#+\s*/, "").split(/[：:，,。]/)[0]!.trim();
  return first && first.length <= 10 ? first : p.id === "main" ? "主分身" : p.id;
}
