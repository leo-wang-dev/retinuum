/**
 * A2A 入站：别的 Agent 经 JSON-RPC 2.0 给分身发消息（手写，不引 Express / SDK）。
 *   GET  /.well-known/agent-card.json   名片（不用认证；只有名字和分身列表，不写人设、不列工具）
 *   POST /a2a                           message/send、tasks/get、tasks/cancel（v0.3）；SendMessage、GetTask、CancelTask（v1.0）
 * 对端一个一把令牌，建成访客域的 adapter：pnpm gateway clients add peerX --prefix peerX- --trust visitor（前缀不能用 a2a-：那是主人令牌的线）
 * 线是 <前缀><contextId 或 default>，任务编号就是对端给的 messageId。对端只看得到、停得了自己线上的任务。
 * 等 50 秒：做完了回 completed，没做完回 working，对端用 tasks/get 来取。不做流式、不做推送回调。
 */
import { randomUUID } from "node:crypto";
import type { ThreadKey } from "@retinuum/core";
import { findTurn, keyAs, revoked, sendAs, waitTurn, type HttpCtx, type Route, type TurnDone } from "@retinuum/home";
import { replyText } from "./openai.ts";

const MAX_BODY = 1 << 20;
const CTX = /^[\w.@-]{1,64}$/;
const MID = /^[\w.:-]{1,128}$/;
const V1 = new Set(["SendMessage", "GetTask", "CancelTask"]);
const METHOD: Record<string, "send" | "get" | "cancel"> = { "message/send": "send", SendMessage: "send", "tasks/get": "get", GetTask: "get", "tasks/cancel": "cancel", CancelTask: "cancel" };

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** 任务：v0.3 和 v1.0 的写法不一样（状态、角色的拼法，片段带不带 kind），按调用的方法名回哪一版。 */
function toTask(v1: boolean, id: string, contextId: string, t?: TurnDone) {
  const state = !t ? "working" : t.stop === "done" ? "completed" : t.stop === "aborted" ? "canceled" : "failed";
  const text = t ? replyText(t) : "";
  const message = text ? (v1 ? { role: "ROLE_AGENT", messageId: randomUUID(), parts: [{ text }] } : { kind: "message", role: "agent", messageId: randomUUID(), parts: [{ kind: "text", text }] }) : undefined;
  const status = { state: v1 ? `TASK_STATE_${state.toUpperCase()}` : state, ...(message ? { message } : {}) };
  return v1 ? { id, contextId, status } : { id, contextId, kind: "task", status };
}

export function agentCard(ctx: HttpCtx) {
  const host = ctx.req.headers.host;
  const proto = ctx.req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  return {
    protocolVersion: "0.3.0",
    name: "Retinuum",
    description: "一个私人助理 Agent。",
    url: `${proto}://${host && /^[\w.:[\]-]{1,255}$/.test(host) ? host : "localhost"}/a2a`,
    preferredTransport: "JSONRPC",
    version: "0.1.0",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: ctx.home.personas().map((p) => ({ id: p.id, name: p.id, description: "", tags: [] })),
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    security: [{ bearer: [] }],
  };
}

export function a2aRoute(o: { waitMs?: number } = {}): Route {
  const waitMs = o.waitMs ?? 50_000;
  // 还没做完的任务，按对端分开记：客户端名 → (<客户端名>:a2a:<messageId> → 线)，每个对端最多 200 个，满了挤掉它自己最早的
  // （一个对端刷屏挤不掉别人的）。做完的从 recentTurns 找；网关重启后没做完的查不到（对端拿同一个 messageId 重发能接上）
  const open = new Map<string, Map<string, { key: ThreadKey; contextId: string }>>();

  return async (ctx) => {
    const path = ctx.url.pathname;
    if (path === "/.well-known/agent-card.json" && ctx.req.method === "GET") return ctx.json(200, agentCard(ctx)), true;
    if (path !== "/a2a") return false;
    const rpcError = (status: number, id: unknown, code: number, message: string) => (ctx.json(status, { jsonrpc: "2.0", id: id ?? null, error: { code, message } }), true);
    if (ctx.req.method !== "POST") return rpcError(405, null, -32600, "只收 POST");
    const c = ctx.auth();
    if (!c) return rpcError(401, null, -32000, "令牌不对");
    if (c.role === "node") return rpcError(403, null, -32000, "设备节点不能用这个接口");
    const raw = await ctx.body(MAX_BODY).catch(() => undefined);
    if (!raw) return true;
    let req: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
    try {
      req = JSON.parse(raw.toString("utf8"));
    } catch {
      return rpcError(200, null, -32700, "不是 JSON");
    }
    if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") return rpcError(200, null, -32600, "不是 JSON-RPC 2.0 请求");
    // 通知（没有 id）：JSON-RPC 规定不回；这几个方法都要回结果，通知来的不执行，回 204
    if (!("id" in req)) return ctx.res.writeHead(204).end(), true;
    // 只认自己的键：toString、__proto__ 这些继承来的名字不是方法
    const method = Object.hasOwn(METHOD, req.method) ? METHOD[req.method] : undefined;
    if (!method) return rpcError(200, req.id, -32601, `没有这个方法：${req.method}`);
    const v1 = V1.has(req.method);
    const params = req.params && typeof req.params === "object" ? req.params : {};
    const prefix = c.scope?.threadPrefix ?? "a2a-";
    const mine = (t: TurnDone, full: string) => t.msgIds.includes(full) && t.key.thread.startsWith(prefix);
    let tasks = open.get(c.name);
    if (!tasks) open.set(c.name, (tasks = new Map()));

    try {
      let result: unknown;
      if (method === "send") {
        const m = params.message as { messageId?: unknown; contextId?: unknown; parts?: unknown } | undefined;
        if (!m || typeof m.messageId !== "string" || !MID.test(m.messageId)) throw new RpcError(-32602, "message.messageId 要是 1-128 个字母、数字、_ . : -");
        if (m.contextId !== undefined && (typeof m.contextId !== "string" || !CTX.test(m.contextId))) throw new RpcError(-32602, "contextId 只能是 1-64 个字母、数字、_ . @ -");
        if (!Array.isArray(m.parts)) throw new RpcError(-32602, "message.parts 要是数组");
        const texts = (m.parts as { kind?: unknown; text?: unknown }[]).map((p) => {
          if (typeof p?.text !== "string" || (p.kind !== undefined && p.kind !== "text")) throw new RpcError(-32602, "只收文字片段");
          return p.text;
        });
        const text = texts.join("\n");
        if (!text.trim()) throw new RpcError(-32602, "消息是空的");
        const meta = params.metadata as { persona?: unknown } | undefined;
        const persona = meta?.persona ?? "main";
        if (typeof persona !== "string" || !ctx.home.personas().some((p) => p.id === persona)) throw new RpcError(-32602, `没有分身 ${String(persona)}`);
        const contextId = (m.contextId as string | undefined) ?? "default";
        let key: ThreadKey;
        try {
          key = keyAs(ctx.home, c, persona, `${prefix}${contextId}`, ctx.clients());
        } catch (err) {
          throw new RpcError(-32602, err instanceof Error ? err.message : String(err));
        }
        const msgId = `a2a:${m.messageId}`;
        const full = `${c.name}:${msgId}`;
        // 同一个 messageId 换了 contextId / 分身：收件箱只在一条线里去重，不拦就会跑两遍。任务 id 就是 messageId，一个 id 只对一件事
        const was = tasks.get(full)?.key ?? ctx.home.recentTurns().find((t) => mine(t, full))?.key;
        if (was && (was.persona !== key.persona || was.thread !== key.thread)) throw new RpcError(-32602, `messageId ${m.messageId} 已经用在别的 contextId 或分身上了`);
        // 重发同一个 messageId：收件箱去重（返回 false），找那一轮（挤出 recentTurns 的到线的日志里找），还没做完就照样等
        const fresh = await sendAs(ctx.home, c, persona, key.thread, text, msgId, ctx.clients());
        const found = fresh ? "pending" : findTurn(ctx.home, key, full);
        if (!found) throw new RpcError(-32001, "这个 messageId 投过，但找不到那一次（换一个 messageId 重发）");
        if (found === "pending") {
          tasks.set(full, { key, contextId });
          if (tasks.size > 200) tasks.delete(tasks.keys().next().value!);
        }
        const t = found === "pending" ? await waitTurn(ctx.home, full, waitMs, undefined, key) : found;
        if (t) tasks.delete(full);
        const task = toTask(v1, m.messageId, contextId, t);
        result = v1 ? { task } : task;
      } else {
        const id = params.id;
        if (typeof id !== "string" || !MID.test(id)) throw new RpcError(-32602, "要给任务 id");
        const full = `${c.name}:a2a:${id}`;
        const done = ctx.home.recentTurns().find((t) => mine(t, full));
        const pending = tasks.get(full);
        const contextId = (t: TurnDone) => t.key.thread.slice(prefix.length);
        if (method === "get") {
          if (done) result = toTask(v1, id, contextId(done), done);
          else if (pending) result = toTask(v1, id, pending.contextId);
          else throw new RpcError(-32001, "没有这个任务");
        } else {
          if (done) throw new RpcError(-32002, "任务已经结束，停不了");
          if (!pending) throw new RpcError(-32001, "没有这个任务");
          // 停的是这条线正在跑的那一轮；消息还排着没开始的话停不到它，照实回 working
          await ctx.home.abort(pending.key);
          const t = await waitTurn(ctx.home, full, 5000, undefined, pending.key);
          if (t) tasks.delete(full);
          result = toTask(v1, id, pending.contextId, t);
        }
      }
      // 等的时候令牌被吊销了：不给结果
      if (revoked(ctx.clients(), c)) return rpcError(401, req.id, -32000, "令牌已经吊销");
      ctx.json(200, { jsonrpc: "2.0", id: req.id ?? null, result });
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      rpcError(200, req.id, err.code, err.message);
    }
    return true;
  };
}
