import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { LlmClient } from "@retinuum/core";
import { startHome } from "@retinuum/home";
import { expect } from "vitest";
import { parseBigJson } from "../src/xingyun.ts";

export type Brain = (ctx: Context) => string | AssistantMessage | Promise<string | AssistantMessage>;
export const llmOf = (brain: Brain): LlmClient => ({
  modelId: "fake",
  contextWindow: 100_000,
  maxOutput: 1000,
  async call(ctx) {
    const r = await brain(ctx);
    return typeof r === "string" ? fauxAssistantMessage(r) : r;
  },
});
export const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const userText = (ctx: Context) => JSON.stringify(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));

export async function homeOf(brain: Brain, debounceMs = 100) {
  const data = await mkdtemp(join(tmpdir(), "rt-wt-"));
  const home = await startHome({ data, llm: llmOf(brain), ownerId: "leo", tools: (b) => b.filter((t) => !t.tool.name.startsWith("web_")), inbox: { debounceMs } });
  const events: { key: string; source: string; external: boolean; text: string }[] = [];
  home.subscribe((e) => {
    if (e.type === "event" && e.event.type === "inbox/received") events.push({ key: `${e.key.persona}/${e.key.thread}/${e.key.trust.kind}`, source: e.event.source, external: e.event.external, text: e.event.text });
  });
  let turns = 0;
  home.subscribe((e) => {
    if (e.type === "turn-done") turns++;
  });
  return { data, home, events, turns: () => turns };
}

/** 假的 HTTP 接口：按路径给回答，记下每次请求。 */
export function fakeFetch(routes: Record<string, (body: any, url: URL) => unknown>) {
  const calls: { path: string; body: any; raw: string; headers: any }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const raw = String(init?.body ?? "");
    const body = raw ? parseBigJson(raw) : undefined; // 大整数按原文
    calls.push({ path: u.pathname, body, raw, headers: init?.headers });
    const h = routes[u.pathname];
    if (!h) return new Response(JSON.stringify({ ok: false, code: 404, message: "no route" }), { status: 404 });
    const out = await h(body, u);
    return out instanceof Response ? out : new Response(typeof out === "string" ? out : JSON.stringify(out));
  }) as typeof fetch;
  return { f, calls };
}
