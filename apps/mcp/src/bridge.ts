/**
 * MCP 桥：把分身当成一个工具给 Claude Code / Cursor 用（stdio 进程，用 adapter 令牌连网关）。
 * 工具只有三个：ask（问分身）、wait（接着等没做完的 ask）、personas（有哪些分身）。
 * 不给审批工具：调用方不能批自己的动作，审批只在主人的渠道里。
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import type { GatewayHome, TurnDone } from "@retinuum/home";
import { z } from "zod";

interface Job {
  persona: string;
  done: Promise<TurnDone>;
  /** 调用方取消了这次 ask（MCP 的 notifications/cancelled）：还没轮到就不投，正在跑就叫停。 */
  cancelled?: boolean;
  turn?: TurnDone;
  /** 给出 ticket 的时间：过了 ticketMs 没人来取就作废（jobs 不会一直涨）。 */
  at?: number;
  /** 这一轮里「在等主人批」的提醒。 */
  waits: string[];
}

/**
 * 一个桥进程只用一条线（<前缀>main），问题排队一个一个问：同一条线上同时来的几条会被收件箱合成一轮。
 * waitMs：一次工具调用最多等多久（客户端的工具调用超时多在一两分钟），没做完就给 ticket；ticketMs：ticket 多久没人取就作废（默认 30 分钟）。
 */
export function createMcpBridge(home: GatewayHome, o: { waitMs?: number; ticketMs?: number } = {}): () => McpServer {
  const waitMs = o.waitMs ?? 50_000;
  const ticketMs = o.ticketMs ?? 30 * 60_000;
  if (!home.scope) throw new Error("要用 adapter 令牌（pnpm gateway clients add <名字> --prefix mcp-<名字>- --trust owner）");
  const thread = `${home.scope.threadPrefix}main`;
  const jobs = new Map<string, Job>();
  let tail: Promise<unknown> = Promise.resolve();
  let current: Job | undefined;

  home.subscribe((e) => {
    if (e.type === "notice" && e.key?.thread === thread && current) {
      const n = /#(\d+)/.exec(e.text)?.[1];
      current.waits.push(n ? `#${n}` : e.text);
    }
  });

  const ask = (persona: string, text: string): Job => {
    const job = { persona, waits: [] as string[] } as Job;
    const run = async () => {
      if (job.cancelled) throw new Error("调用方取消了");
      current = job;
      const msgId = randomUUID();
      const full = `${home.client}:${msgId}`;
      let unsub = () => {};
      const turn = new Promise<TurnDone>((ok) => {
        unsub = home.subscribe((e) => {
          if (e.type === "turn-done" && e.turn.msgIds.includes(full)) ok(e.turn);
        });
      });
      try {
        await home.send({ persona, thread, trust: home.ownerDm(persona).trust }, text, { msgId });
        job.turn = await turn;
        return job.turn;
      } finally {
        unsub();
        if (current === job) current = undefined;
      }
    };
    job.done = tail.then(run, run);
    tail = job.done.catch(() => {});
    return job;
  };

  const answer = (t: TurnDone, waits: string[]) => {
    const parts = [t.text || "（没有文字回复）"];
    if (t.files.length) parts.push(`附件：${t.files.map((f) => basename(f)).join("、")}`);
    if (t.stop !== "done") parts.push(`（这一轮没正常做完：${t.stop}）`);
    if (waits.length) parts.push(`（中间等过主人在他的渠道里批 ${waits.join("、")}）`);
    return parts.join("\n\n");
  };

  /** 调用方取消了 ask：不再占着队列。正在跑的叫停（这一轮以 aborted 结束，后面的接着问）。 */
  const cancel = (job: Job) => {
    job.cancelled = true;
    if (current === job) void home.abort({ persona: job.persona, thread, trust: home.ownerDm(job.persona).trust }).catch(() => {});
  };

  /** 等到做完或超时；超时给 ticket。等的时候每 10 秒发一次进度（支持「有进度就续期」的客户端不会超时）。 */
  const settle = async (ticket: string, job: Job, ctx: ServerContext) => {
    const token = ctx.mcpReq._meta?.progressToken;
    let n = 0;
    const beat = token === undefined ? undefined : setInterval(() => void ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message: "分身还在做" } }).catch(() => {}), 10_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const t = await Promise.race([job.done, new Promise<undefined>((ok) => (timer = setTimeout(() => ok(undefined), waitMs)))]).catch((err) => {
        jobs.delete(ticket);
        throw err;
      });
      if (t) {
        jobs.delete(ticket);
        return { content: [{ type: "text" as const, text: answer(t, job.waits) }], isError: t.stop === "error" };
      }
      for (const [k, j] of jobs) if (Date.now() - j.at! > ticketMs) jobs.delete(k);
      job.at = Date.now();
      jobs.set(ticket, job);
      const waiting = job.waits.length ? `正在等主人在他的渠道里批 ${job.waits.join("、")}。` : "";
      return { content: [{ type: "text" as const, text: `分身还没做完。${waiting}过一会儿调用 wait，参数 {"ticket":"${ticket}"} 接着等结果。` }] };
    } finally {
      clearTimeout(timer);
      clearInterval(beat);
    }
  };

  return () => {
    const server = new McpServer({ name: "retinuum", version: "0.0.0" });
    server.registerTool(
      "ask",
      {
        description: "问主人的私人助理（分身）一件事，返回它的回答。它有主人的记忆和工具；对外的动作可能要主人在他的渠道里批。一轮做得久时先返回 ticket，再用 wait 接着等。",
        inputSchema: z.object({ text: z.string().min(1).describe("要问或要它办的事"), persona: z.string().optional().describe("哪个分身，默认 main（personas 列出全部）") }),
      },
      async ({ text, persona }, ctx) => {
        const p = persona ?? "main";
        if (!home.personas().some((x) => x.id === p)) return { content: [{ type: "text", text: `没有分身 ${p}` }], isError: true };
        const job = ask(p, text);
        ctx.mcpReq.signal.addEventListener("abort", () => cancel(job), { once: true });
        return settle(randomUUID().slice(0, 8), job, ctx);
      },
    );
    server.registerTool(
      "wait",
      { description: "接着等 ask 返回的 ticket 的结果。", inputSchema: z.object({ ticket: z.string() }) },
      async ({ ticket }, ctx) => {
        const job = jobs.get(ticket);
        if (job && Date.now() - job.at! > ticketMs) jobs.delete(ticket);
        if (!job || !jobs.has(ticket)) return { content: [{ type: "text", text: `没有这个 ticket（或已经取过结果）：${ticket}` }], isError: true };
        return settle(ticket, job, ctx);
      },
    );
    server.registerTool("personas", { description: "列出可以问的分身。" }, async () => ({
      content: [{ type: "text", text: home.personas().map((p) => p.id).join("\n") }],
    }));
    return server;
  };
}
