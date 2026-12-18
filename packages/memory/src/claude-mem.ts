import type { HarnessEvent, ThreadKey } from "@retinuum/core";

/** claude-mem 的一条观察（format=json 返回的行，只取用得到的字段）。 */
export interface Observation {
  id: number;
  project: string;
  type: string;
  title: string;
  facts: string[];
  narrative: string;
  createdAt: string;
}

export interface ClaudeMem {
  /** 送进一轮对话：init（这一轮的主人原话）+ 一个装着对话记录的工具事件。 */
  ingest(key: ThreadKey, prompt: string, transcript: string, tainted?: boolean): Promise<void>;
  /** 只查一个 project；返回结果里不属于这个 project 的行一律丢掉（它自己不强制过滤）。 */
  search(project: string, query: string, limit: number): Promise<Observation[]>;
  /** 等它把送进去的都处理完（停 worker 前用，否则正在总结的那轮会丢）。超时返回 false。 */
  waitDrained(o?: { timeoutMs?: number; intervalMs?: number }): Promise<boolean>;
}

const PLATFORM = "retinuum";
export const TOOL_NAME = "PersonalAssistantChat";

/**
 * 每条对话线写进哪个 claude-mem project：
 *   <分身>        主人的线，没碰过外部内容的轮次——读回来当主人自己的记忆
 *   <分身>~x      主人的线，读过网页、收过外部消息的轮次——读回来按外部内容对待
 *   <分身>~g~<群> 每个群一个——读回来按外部内容对待
 * 访客和分身间对话不进长期记忆。分身名不许带 ~ 和 /，免得和别人的 project 撞名。
 */
export function projectFor(key: ThreadKey, tainted = false): string | undefined {
  if (/[~/]/.test(key.persona)) throw new Error(`分身名不能带 ~ 或 /：${key.persona}`);
  if (key.trust.kind === "owner") return tainted ? `${key.persona}~x` : key.persona;
  if (key.trust.kind === "group") return `${key.persona}~g~${key.thread}`;
  return undefined;
}

/** 某条线能读哪些 project：主人私聊读自己、自己的沾染区和这个分身下的所有群；群只读自己；其他没有。 */
export function readableProjects(viewer: ThreadKey, groups: string[]): string[] {
  if (viewer.trust.kind === "owner")
    return [viewer.persona, `${viewer.persona}~x`, ...groups.map((g) => projectFor({ ...viewer, thread: g, trust: { kind: "group", id: g } })!)];
  const own = projectFor(viewer);
  return own ? [own] : [];
}

export function createClaudeMem(opts: { baseUrl: string; token?: string; fetch?: typeof fetch }): ClaudeMem {
  const f = opts.fetch ?? fetch;
  const headers = { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) };
  const call = async (path: string, body?: unknown) => {
    const res = await f(opts.baseUrl + path, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`claude-mem ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json() as Promise<any>;
  };
  return {
    async ingest(key, prompt, transcript, tainted = false) {
      const project = projectFor(key, tainted);
      if (!project) return;
      const session = { contentSessionId: `${key.persona}/${key.thread}`, platformSource: PLATFORM, project };
      await call("/api/sessions/init", { ...session, prompt });
      await call("/api/sessions/observations", { ...session, tool_name: TOOL_NAME, tool_input: { thread: key.thread }, tool_response: transcript });
    },
    async waitDrained({ timeoutMs = 60_000, intervalMs = 500 } = {}) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const s = await call("/api/processing-status");
        if (!s.isProcessing && !s.queueDepth) return true;
        if (Date.now() + intervalMs > deadline) return false;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    },
    async search(project, query, limit) {
      const q = new URLSearchParams({ query, project, platformSource: PLATFORM, format: "json", type: "observations", limit: String(limit) });
      const data = await call(`/api/search?${q}`);
      return ((data.observations ?? []) as any[])
        .filter((r) => r.project === project)
        .map((r) => ({
          id: Number(r.id),
          project: String(r.project),
          type: String(r.type ?? ""),
          title: String(r.title ?? ""),
          facts: parseList(r.facts),
          narrative: String(r.narrative ?? ""),
          createdAt: String(r.created_at ?? ""),
        }));
    },
  };
}

function parseList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  try {
    const p = JSON.parse(String(v ?? "[]"));
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…（略）` : s);
const textOf = (content: { type: string; text?: string }[]) => content.map((c) => (c.type === "text" ? c.text : "[图片]")).join("\n");

/**
 * 把一轮的事件写成给记忆观察者看的对话记录。
 * 外部工具结果（网页、搜索）只写工具名不写正文：观察者是另一个模型，网页里的注入会被它写成"主人的记忆"。
 * 结论会出现在助理的回复里，所以不丢有用的信息。主人线里的外部消息同样不写正文（群线里的保留：群的记忆读回来本来就按外部内容对待）。
 * tainted：这一轮碰过外部内容，助理的回复也可能被带偏，送进沾染区。
 */
export function transcriptOf(events: HarnessEvent[], opts: { keepExternalMessages?: boolean } = {}): { prompt: string; text: string; tainted: boolean } {
  const lines: string[] = [];
  const owner: string[] = [];
  let tainted = false;
  for (const e of events) {
    if (e.type === "inbox/received") {
      const who = e.source === "owner" ? (e.external ? "群成员" : "主人") : e.source === "channel" ? "群成员或访客" : e.source === "schedule" ? "定时任务" : e.source;
      const t = e.fullText ?? e.text;
      if (e.external) tainted = true;
      if (who === "主人") owner.push(t);
      lines.push(e.external && !opts.keepExternalMessages ? `${who}：（外部内容，未收录）` : `${who}：${clip(t, 4000)}`);
    } else if (e.type === "tool/result" && !e.name.startsWith("history_") && !e.name.startsWith("memory_")) {
      if (e.external) tainted = true;
      lines.push(e.external ? `助理调用 ${e.name} → （外部内容，未收录）` : `助理调用 ${e.name} → ${clip(textOf(e.content), 2000)}`);
    } else if (e.type === "llm/response") {
      const t = textOf(e.message.content.filter((c) => c.type === "text"));
      if (t.trim()) lines.push(`助理：${clip(t, 4000)}`);
    }
  }
  return { prompt: owner.join("\n") || lines[0] || "", text: lines.join("\n"), tainted };
}
