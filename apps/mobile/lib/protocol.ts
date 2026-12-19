/**
 * 网关协议里 App 用到的那部分（照 packages/home/src/gateway.ts；那边依赖 node，App 里不能直接引）。
 * 改了网关的 PROTOCOL 这里也要跟着改。
 */
export const PROTOCOL = 2;

export interface ThreadKey {
  persona: string;
  thread: string;
  trust: { kind: "owner" | "group" | "visitor"; id: string };
}
export interface Persona {
  id: string;
}
export interface Approval {
  n: number;
  key: ThreadKey;
  seq: number;
  name: string;
  args: unknown;
  reason: string;
}
/** 日志事件（只列 App 显示的字段）。 */
export interface LogEvent {
  seq: number;
  type: string;
  [k: string]: unknown;
}
export type HomeEvent =
  | { type: "approval"; approval: Approval }
  | { type: "event"; key: ThreadKey; event: LogEvent }
  | { type: "delta"; key: ThreadKey; delta: { type: string; text?: string } }
  | { type: "notice"; text: string; key?: ThreadKey }
  | { type: "turn-done"; turn: { key: ThreadKey; text: string } }
  | { type: "resuming"; key: ThreadKey };

export interface Ready {
  type: "ready";
  protocol: number;
  role: "owner" | "adapter" | "node";
  client: string;
  owner: ThreadKey["trust"];
  personas: Persona[];
  pending: Approval[];
}
export type ServerMsg =
  | Ready
  | { type: "home"; event: HomeEvent }
  | { type: "reply"; id: number; ok: true; value?: unknown; personas: Persona[] }
  | { type: "reply"; id: number; ok: false; error: string; personas: Persona[] }
  | { type: "node/invoke"; id: string; capability: string; args: unknown };

const textOf = (content: unknown) => (Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("") : "");
const short = (v: unknown, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** 日志事件 → 聊天里的一行（和控制台一样；不认识的不显示）。 */
export function line(e: LogEvent): { k: number; who: "me" | "bot" | "tool"; text: string } | undefined {
  if (e.type === "inbox/received") return e.source === "owner" ? { k: e.seq, who: "me", text: String(e.text) } : { k: e.seq, who: "tool", text: `（${String(e.source)}）${short(e.text, 300)}` };
  if (e.type === "llm/response") {
    const t = textOf((e.message as { content?: unknown })?.content);
    return t ? { k: e.seq, who: "bot", text: t } : undefined;
  }
  if (e.type === "tool/call") return { k: e.seq, who: "tool", text: `▸ ${String(e.name)} ${short(e.args, 160)}` };
  if (e.type === "turn/end" && e.stop !== "done") return { k: e.seq, who: "tool", text: `（这一轮停了：${String(e.stop)}）` };
  return undefined;
}
