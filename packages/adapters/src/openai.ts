/**
 * OpenAI 兼容接口：别的前端（Open WebUI 等）、别的平台把分身当一个「模型」调。
 *   GET  /v1/models             列出分身：retinuum/<分身>
 *   POST /v1/chat/completions   model 选分身；只投最后一条 user 消息
 * 认证：Authorization: Bearer <clients.json 里的令牌>。主人令牌走主人域、算主人原话，线是 openai-<user>；
 * adapter 令牌按它的范围（前缀、主人域/访客域、asOwner），线是 <前缀><user>。
 * 历史以线自己的日志为准：前端「编辑重发」改的是前端的历史，改不了分身这边的。
 * 不收 tools：分身用自己的工具。
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { STOP_TEXT } from "@retinuum/channel";
import { findTurn, keyAs, revoked, sendAs, waitTurn, type HttpCtx, type Route, type TurnDone } from "@retinuum/home";

const MAX_BODY = 4 << 20;
const USER = /^[\w.@-]{1,64}$/;
const IDEM = /^[\w.:-]{1,128}$/;

/** 一轮的回复给 HTTP 调用方：没文字时说一句为什么停；附件只给文件名（本机路径不外露，文件只在主人的渠道里发）。 */
export function replyText(t: TurnDone): string {
  const text = t.text || STOP_TEXT[t.stop] || (t.stop === "aborted" ? "这一轮被中断了。" : "");
  const files = t.files ?? [];
  if (!files.length) return text;
  return `${text}${text ? "\n\n" : ""}（附件：${files.map((f) => basename(f)).join("，")}，只能在主人的渠道里收）`;
}

const oaiError = (ctx: HttpCtx, status: number, message: string, code: string | null = null, type = "invalid_request_error") => (ctx.json(status, { error: { message, type, param: null, code } }), true);

/** 最后一条 user 消息的文字（字符串，或 text 片段拼起来）；别的片段（图片、音频、文件）不收。 */
function lastUserText(messages: unknown): { text: string } | { error: string } {
  if (!Array.isArray(messages)) return { error: "messages 要是数组" };
  const m = (messages as { role?: unknown; content?: unknown }[]).findLast((x) => x?.role === "user");
  if (!m) return { error: "messages 里没有 user 消息" };
  let text = "";
  if (typeof m.content === "string") text = m.content;
  else if (Array.isArray(m.content)) {
    for (const p of m.content as { type?: unknown; text?: unknown }[]) {
      if (p?.type !== "text" || typeof p.text !== "string") return { error: `只收文字（不支持 ${String(p?.type)}）` };
      text += (text ? "\n" : "") + p.text;
    }
  }
  return text.trim() ? { text } : { error: "最后一条 user 消息是空的" };
}

export function openaiRoute(o: { waitMs?: number; pingMs?: number } = {}): Route {
  const waitMs = o.waitMs ?? 10 * 60_000;
  const pingMs = o.pingMs ?? 15_000;
  // 同一条线同时只接一个请求，第二个回 409：收件箱会把排着的消息合成一轮，两个调用方会拿到同一个回答
  const busy = new Set<string>();

  return async (ctx) => {
    const path = ctx.url.pathname;
    if (path !== "/v1/models" && path !== "/v1/chat/completions") return false;
    const c = ctx.auth();
    if (!c) return oaiError(ctx, 401, "令牌不对", "invalid_api_key", "authentication_error");
    if (c.role === "node") return oaiError(ctx, 403, "设备节点不能用这个接口", null, "permission_error");

    if (path === "/v1/models") {
      if (ctx.req.method !== "GET") return oaiError(ctx, 405, "只收 GET");
      ctx.json(200, { object: "list", data: ctx.home.personas().map((p) => ({ id: `retinuum/${p.id}`, object: "model", created: 0, owned_by: "retinuum" })) });
      return true;
    }

    if (ctx.req.method !== "POST") return oaiError(ctx, 405, "只收 POST");
    const raw = await ctx.body(MAX_BODY).catch(() => undefined);
    if (!raw) return true; // 太大，已经回了 413
    let b: Record<string, unknown>;
    try {
      b = JSON.parse(raw.toString("utf8"));
    } catch {
      return oaiError(ctx, 400, "请求体不是 JSON");
    }
    if (!b || typeof b !== "object" || Array.isArray(b)) return oaiError(ctx, 400, "请求体要是 JSON 对象");
    if (b.tools !== undefined || b.tool_choice !== undefined || b.functions !== undefined || b.function_call !== undefined) return oaiError(ctx, 400, "不支持 tools：分身用自己的工具", "unsupported_parameter");
    const persona = typeof b.model === "string" && b.model ? b.model.replace(/^retinuum\//, "") : "main";
    if (!ctx.home.personas().some((p) => p.id === persona)) return oaiError(ctx, 404, `没有这个模型：${String(b.model)}`, "model_not_found");
    const user = b.user ?? "default";
    if (typeof user !== "string" || !USER.test(user)) return oaiError(ctx, 400, "user 只能是 1-64 个字母、数字、_ . @ -");
    const input = lastUserText(b.messages);
    if ("error" in input) return oaiError(ctx, 400, input.error);
    const idem = ctx.req.headers["idempotency-key"];
    if (idem !== undefined && (typeof idem !== "string" || !IDEM.test(idem))) return oaiError(ctx, 400, "Idempotency-Key 只能是 1-128 个字母、数字、_ . : -");

    const thread = `${c.scope?.threadPrefix ?? "openai-"}${user}`;
    let key;
    try {
      key = keyAs(ctx.home, c, persona, thread, ctx.clients());
    } catch (err) {
      return oaiError(ctx, 403, err instanceof Error ? err.message : String(err), null, "permission_error");
    }
    const visitor = c.scope?.trust === "visitor";
    const k = `${persona}/${thread}`;
    if (busy.has(k)) return oaiError(ctx, 409, "这条线上一个请求还没完，等它完了再发", "thread_busy");
    busy.add(k);
    const gone = new AbortController();
    // 调用方断开：访客域的线就停下这一轮（没人等了）；主人域的不停，免得一个前端断网把主人的活停掉
    const onClose = () => {
      if (ctx.res.writableEnded) return;
      gone.abort();
      if (visitor) void ctx.home.abort(key);
    };
    ctx.res.on("close", onClose);
    try {
      const msgId = `openai:${idem ?? randomUUID()}`;
      // 返回 false 是重试（同一个 Idempotency-Key 已经投过）：不再投，按 msgId 找那一轮（挤出 recentTurns 的到线的日志里找），还没做完就接着等
      const fresh = await sendAs(ctx.home, c, persona, thread, input.text, msgId, ctx.clients());
      const found = fresh ? "pending" : findTurn(ctx.home, key, `${c.name}:${msgId}`);
      if (!found) return oaiError(ctx, 409, "这个 Idempotency-Key 投过，但这条线的日志里找不到那一次（换一个 key 重发）", "idempotency_key_unknown");
      const wait = () => (found === "pending" ? waitTurn(ctx.home, `${c.name}:${msgId}`, waitMs, gone.signal, key) : Promise.resolve(found));
      const base = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: `retinuum/${persona}` };

      if (b.stream !== true) {
        const t = await wait();
        if (gone.signal.aborted) return true;
        // 等的时候令牌被吊销了：不给回答
        if (revoked(ctx.clients(), c)) return oaiError(ctx, 401, "令牌已经吊销", "invalid_api_key", "authentication_error");
        if (!t) return oaiError(ctx, 504, "等了太久还没做完（这一轮还在跑，带同一个 Idempotency-Key 重试能接上）", "timeout", "server_error");
        ctx.json(200, { ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: replyText(t) }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
        return true;
      }

      // 流式：等的时候每 15 秒一行注释保活；最后一次性发整段回复（不发中途的「我先查一下」，和渠道一样）
      ctx.res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      const write = (v: unknown) => ctx.res.write(`data: ${JSON.stringify(v)}\n\n`);
      const chunk = (delta: Record<string, string>, finish: string | null) => write({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] });
      const ping = setInterval(() => ctx.res.write(": ping\n\n"), pingMs);
      const t = await wait().finally(() => clearInterval(ping));
      if (gone.signal.aborted) return true;
      if (revoked(ctx.clients(), c)) write({ error: { message: "令牌已经吊销", type: "authentication_error", param: null, code: "invalid_api_key" } });
      else if (t) {
        chunk({ role: "assistant", content: replyText(t) }, null);
        chunk({}, "stop");
      } else write({ error: { message: "等了太久还没做完（这一轮还在跑，带同一个 Idempotency-Key 重试能接上）", type: "server_error", param: null, code: "timeout" } });
      ctx.res.end("data: [DONE]\n\n");
      return true;
    } finally {
      busy.delete(k);
      ctx.res.off("close", onClose);
    }
  };
}
