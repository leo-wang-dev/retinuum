/**
 * 终端里和一个分身对话：pnpm chat --log ./data/owner.jsonl [--model bailian/deepseek-v4.1-flash]
 * 模型也可用环境变量 RETINUUM_MODEL 指定；API key 从环境变量读（百炼用 DASHSCOPE_API_KEY）。
 * 普通一行 = 插话（steer）；">>" 开头 = 排队（followUp）；Ctrl+C 一次中断本轮，两秒内连按两次退出。
 * 进程被杀后用同一个 --log 重启，会先把上次没跑完的一轮跑完。
 * 网页搜索要环境变量 TAVILY_API_KEY。要主人确认的工具调用会显示审批卡，回 y（这次允许）/ a（以后都允许）/ n（拒绝）。
 * 定时任务存在日志旁边的 jobs.json；分身用 routine 工具自己建，到点投进这条对话线（停机错过的补一次）。
 * 记忆都在日志旁边：index.db（原始消息全文检索）、memory/（remember 写的事实，可手改）、claude-mem/（长期记忆）。
 * claude-mem 要装 bun（或用 RETINUUM_BUN 指定）和 DASHSCOPE_API_KEY；起不来就不带 memory_search 继续。--no-claude-mem 关掉。
 */
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createLlmClient, loadModels, openJsonlEventLog, resolveModel, type HarnessEvent } from "@retinuum/core";
import { createThread, planResume, type ThreadRunner } from "@retinuum/loop";
import { attachMemory, createClaudeMem, historySearchTool, memoryDirectory, memorySearchTool, openMemoryIndex, rememberTool, startClaudeMem, type ClaudeMemWorker } from "@retinuum/memory";
import { createScheduler, routineTool } from "@retinuum/schedule";
import { basicTools } from "@retinuum/tools-basic";
import { webTools } from "@retinuum/tools-web";

const { values } = parseArgs({
  options: {
    log: { type: "string", default: "./data/owner.jsonl" },
    model: { type: "string", default: process.env.RETINUUM_MODEL ?? "bailian/deepseek-v4.1-flash" },
    "no-claude-mem": { type: "boolean", default: false },
  },
});

const SYSTEM_PROMPT = `你是主人的私人助理，运行在 Retinuum 上。
- 用中文回答，先结论后细节，简洁。
- 你可以用 read、write、edit、bash 操作这台机器，用 web_search、web_fetch 查网页；工作目录是 ${process.cwd()}。
- 主人要你定时或到点做事，用 routine 建定时任务；时间带时区（主人在 ${Intl.DateTimeFormat().resolvedOptions().timeZone}）；"N 分钟后"用 inMinutes，不用自己算时刻。
- 需要更早的对话细节时，用 history_read 按编号取原文。
- 主人说"记住……"时用 remember。`;

const clip = (s: string, n = 160) => {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > n ? flat.slice(0, n) + "…" : flat;
};
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

const models = loadModels();
const model = resolveModel(models, values.model);
const path = resolve(values.log);
await mkdir(dirname(path), { recursive: true });
const key = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "owner" } } as const;
const log = await openJsonlEventLog(path, key);
const index = openMemoryIndex(resolve(dirname(path), "index.db"));
index.sync(await log.readAll()); // 补上索引里还没有的（插入已有的会跳过）
const memRoot = resolve(dirname(path), "memory");
const directory = memoryDirectory({ root: memRoot });
let worker: ClaudeMemWorker | undefined;
if (!values["no-claude-mem"] && process.env.DASHSCOPE_API_KEY) {
  try {
    worker = await startClaudeMem({
      dataDir: resolve(dirname(path), "claude-mem"),
      port: Number(process.env.RETINUUM_CLAUDE_MEM_PORT ?? 37811),
      bun: process.env.RETINUUM_BUN,
      llm: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: process.env.DASHSCOPE_API_KEY, model: process.env.RETINUUM_MEMORY_MODEL ?? "deepseek-v4.1-flash" },
    });
  } catch (err) {
    console.log(`\x1b[2m[claude-mem 没起来，先不带长期记忆：${err instanceof Error ? err.message : err}]\x1b[0m`);
  }
}
const mem = worker && createClaudeMem({ baseUrl: worker.baseUrl });
// 被 kill / 关终端时走正常 exit，让启动器带走 claude-mem（默认处理不触发 exit 事件）
for (const sig of ["SIGTERM", "SIGHUP"] as const) process.once(sig, () => process.exit(128 + (sig === "SIGTERM" ? 15 : 1)));
// 到点投进收件箱：来源 schedule，msgId 防止重启后重复触发
let thread!: ThreadRunner;
const scheduler = await createScheduler({
  path: resolve(dirname(path), "jobs.json"),
  deliver: (d) => thread.send(d.text, { source: "schedule", msgId: d.msgId }),
});
const tools = [
  ...basicTools(),
  ...webTools(),
  routineTool(scheduler),
  historySearchTool(index),
  rememberTool({ root: memRoot }),
  ...(mem ? [memorySearchTool({ mem, index })] : []),
];
if (planResume(await log.readAll(), (n) => tools.find((t) => t.tool.name === n)?.idempotent ?? false).kind !== "clean")
  console.log(dim("[上次有一轮没跑完，先接着跑完]"));

thread = await createThread({
  log,
  llm: createLlmClient(models, model),
  tools,
  systemPrompt: () => [SYSTEM_PROMPT, directory(key)].filter(Boolean).join("\n\n"),
  cwd: process.cwd(),
});
const memory = attachMemory(thread, key, { index, mem, onError: (err) => print(dim(`[记忆出错：${clip(String(err))}]`)) });
let lastSend: Promise<unknown> = Promise.resolve(); // 管道输入：输入结束时最后一条可能还没落盘
const quit = async () => {
  await lastSend;
  await thread.whenIdle();
  await memory.flush();
  if (mem && worker) {
    print(dim("[等长期记忆把这次的对话整理完…]"));
    if (!(await mem.waitDrained().catch(() => false))) print(dim("[长期记忆等了一分钟还没整理完就退出了，这一段可能没记进去]"));
  }
  await worker?.stop();
  process.exit(0);
};
let busy = false;
const pendingApprovals: number[] = []; // 在等主人回答的审批，先来先答
let midLine = false;
const print = (s: string) => {
  if (midLine) process.stdout.write("\n");
  console.log(s);
  midLine = false;
};

function show(e: HarnessEvent) {
  // 任何本轮内的事件都说明在忙（包括启动时续跑的那一轮，它没有新的 turn/start）
  if (e.type !== "turn/end") busy = true;
  switch (e.type) {
    case "tool/call":
      print(dim(`[调用 ${e.name} ${clip(JSON.stringify(e.args), 120)}]`));
      break;
    case "tool/result":
      print(dim(`[${e.isError ? "出错" : "结果"} ${clip(e.content.map((c) => (c.type === "text" ? c.text : "[图片]")).join(" "))}]`));
      break;
    case "inbox/received":
      if (e.source !== "owner") print(dim(`[${e.source === "schedule" ? "定时任务到点" : `收到 ${e.source}`}] ${clip(e.text)}`));
      break;
    case "approval/requested":
      pendingApprovals.push(e.seq);
      print(`\x1b[33m[需要你确认] ${e.name} ${clip(JSON.stringify(e.args), 200)}\n  原因：${e.reason}\n  回 y 这次允许 / a 以后都允许 / n 拒绝\x1b[0m`);
      break;
    case "approval/answered": {
      const i = pendingApprovals.indexOf(e.requestSeq);
      if (i >= 0) pendingApprovals.splice(i, 1);
      if (e.choice === "expired") print(dim("[审批过期，按拒绝处理]"));
      break;
    }
    case "context/cleared":
      print(dim(`[压缩：清理了 ${e.seqs.length} 条旧工具输出]`));
      break;
    case "context/compacted":
      print(dim(`[压缩：写了摘要${e.fallback ? "（兜底记录）" : ""}，从 #${e.firstKeptSeq} 起原样保留]`));
      break;
    case "turn/end":
      busy = false;
      print(dim(`[本轮结束：${e.stop}${e.error ? ` ${clip(e.error)}` : ""}]`));
      break;
  }
}

thread.subscribe((e) => {
  if (e.type === "delta" && e.delta.kind === "text") {
    process.stdout.write(e.delta.delta);
    midLine = !e.delta.delta.endsWith("\n");
  } else if (e.type === "logged") show(e.event);
});

scheduler.start();
console.log(dim(`Retinuum · ${values.model} · 日志 ${path} · 长期记忆 ${worker ? "开" : "关"}\n普通一行=插话，">>"开头=排队，Ctrl+C 中断，连按两次退出。`));
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let lastInt = 0;
rl.on("SIGINT", () => {
  if (Date.now() - lastInt < 2000) void quit();
  lastInt = Date.now();
  if (busy) thread.abort();
  print(dim(busy ? "[已中断本轮；再按一次 Ctrl+C 退出]" : "[再按一次 Ctrl+C 退出]"));
});
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  const choice = { y: "once", a: "always", n: "deny" } as const;
  const c = choice[text.toLowerCase() as keyof typeof choice];
  if (c && pendingApprovals.length > 0) {
    thread.answer(pendingApprovals[0]!, c);
    return;
  }
  lastSend = text.startsWith(">>") ? thread.send(text.slice(2).trim(), { mode: "followUp" }) : thread.send(text);
});
rl.on("close", async () => {
  // 输入结束（比如用管道喂进来）：等这一轮跑完再退出
  await quit();
});
await thread.whenIdle();
