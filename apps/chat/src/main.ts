/**
 * 终端里和一家子分身对话：pnpm chat [--data ./data] [--model bailian/deepseek-v4.1-flash]
 * 模型也可用环境变量 RETINUUM_MODEL 指定；API key 从环境变量读（百炼用 DASHSCOPE_API_KEY）。
 * 普通一行 = 插话（steer）；">>" 开头 = 排队（followUp）；Ctrl+C 一次中断本轮，两秒内连按两次退出。
 * 分身：默认和 main 说话；/to <id> 切过去单聊，/new <id> <名字> <做法说明> 开一个，/list 看有哪些。
 *   分身档案在 data/personas/<id>/persona.md（可手改）；每个分身的日志、定时任务在 data/<id>/。
 *   分身之间用 delegate 派活、report 向 main 汇报（急事直接显示给你）、spawn 开后台小助手。
 * 进程被杀后用同一个 --data 重启，会先把没跑完的一轮跑完，没做完的派活也会接着做。
 * 网页搜索要环境变量 TAVILY_API_KEY。要主人确认的工具调用会显示审批卡，回 y（这次允许）/ a（以后都允许）/ n（拒绝）。
 * 记忆：data/index.db（原始消息全文检索）、data/memory/（remember 写的事实，可手改）、data/claude-mem/（长期记忆）。
 * claude-mem 要装 bun（或用 RETINUUM_BUN 指定）和 DASHSCOPE_API_KEY；起不来就不带 memory_search 继续。--no-claude-mem 关掉。
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createLlmClient, loadModels, openJsonlEventLog, resolveModel, type HarnessEvent, type ThreadKey } from "@retinuum/core";
import { createThread, planResume, type ThreadRunner, type ToolDefinition } from "@retinuum/loop";
import { attachMemory, createClaudeMem, historySearchTool, memoryDirectory, memorySearchTool, openMemoryIndex, rememberTool, startClaudeMem, type ClaudeMemWorker } from "@retinuum/memory";
import { createHousehold, createPersona, delegateTool, householdDirectory, MAIN, personaProposeTool, reportTool, spawnTool, type OpenInfo } from "@retinuum/persona";
import { createScheduler, routineTool } from "@retinuum/schedule";
import { basicTools } from "@retinuum/tools-basic";
import { webTools } from "@retinuum/tools-web";

const { values } = parseArgs({
  options: {
    data: { type: "string", default: "./data" },
    model: { type: "string", default: process.env.RETINUUM_MODEL ?? "bailian/deepseek-v4.1-flash" },
    "no-claude-mem": { type: "boolean", default: false },
  },
});

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const BASE_PROMPT = `你运行在 Retinuum 上，是主人的私人助理一家子中的一员。
- 用中文回答，先结论后细节，简洁。
- 你可以用 read、write、edit、bash 操作这台机器，用 web_search、web_fetch 查网页；工作目录是 ${process.cwd()}。
- 需要更早的对话细节时，用 history_read 按编号取原文。`;
const OWNER_PROMPT = `- 主人要你定时或到点做事，用 routine 建定时任务；时间带时区（主人在 ${tz}）；"N 分钟后"用 inMinutes，不用自己算时刻。
- 主人说"记住……"时用 remember。`;

const clip = (s: string, n = 160) => {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > n ? flat.slice(0, n) + "…" : flat;
};
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

const models = loadModels();
const llm = createLlmClient(models, resolveModel(models, values.model));
const data = resolve(values.data);
const personasRoot = join(data, "personas");
await mkdir(data, { recursive: true });
const ownerKey = (persona: string): ThreadKey => ({ persona, thread: "owner-dm", trust: { kind: "owner", id: "owner" } });

const index = openMemoryIndex(join(data, "index.db"));
const memRoot = join(data, "memory");
const directory = memoryDirectory({ root: memRoot });
let worker: ClaudeMemWorker | undefined;
if (!values["no-claude-mem"] && process.env.DASHSCOPE_API_KEY) {
  try {
    worker = await startClaudeMem({
      dataDir: join(data, "claude-mem"),
      port: Number(process.env.RETINUUM_CLAUDE_MEM_PORT ?? 37811),
      bun: process.env.RETINUUM_BUN,
      llm: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: process.env.DASHSCOPE_API_KEY, model: process.env.RETINUUM_MEMORY_MODEL ?? "deepseek-v4.1-flash" },
    });
  } catch (err) {
    console.log(dim(`[claude-mem 没起来，先不带长期记忆：${err instanceof Error ? err.message : err}]`));
  }
}
const mem = worker && createClaudeMem({ baseUrl: worker.baseUrl });
// 被 kill / 关终端时走正常 exit，让启动器带走 claude-mem（默认处理不触发 exit 事件）
for (const sig of ["SIGTERM", "SIGHUP"] as const) process.once(sig, () => process.exit(128 + (sig === "SIGTERM" ? 15 : 1)));

// ---------- 终端显示 ----------
let current = MAIN; // 现在和哪个分身说话
const busy = new Set<string>(); // 正在跑一轮的线
// 在等主人回答的审批。每张卡有编号；只有一张时回 y/a/n，好几张时要写编号（y 2），免得批错线
const pendingApprovals: { thread: ThreadRunner; seq: number; n: number }[] = [];
let cardNo = 0;
const memories: { flush(): Promise<void> }[] = [];
let midLine = false;
const print = (s: string) => {
  if (midLine) process.stdout.write("\n");
  console.log(s);
  midLine = false;
};
const label = (k: ThreadKey) => `${k.persona}/${k.thread}`;
const isCurrent = (k: ThreadKey) => k.persona === current && k.thread === "owner-dm";
const tag = (k: ThreadKey) => (isCurrent(k) ? "" : `[${k.thread === "owner-dm" ? k.persona : `${k.persona}·${k.thread.replace(/~.*/, "")}`}] `);

function show(k: ThreadKey, t: ThreadRunner, e: HarnessEvent) {
  // 任何本轮内的事件都说明在忙（包括启动时续跑的那一轮，它没有新的 turn/start）
  if (e.type !== "turn/end") busy.add(label(k));
  const p = tag(k);
  switch (e.type) {
    case "tool/call":
      print(dim(`${p}[调用 ${e.name} ${clip(JSON.stringify(e.args), 120)}]`));
      break;
    case "tool/result":
      print(dim(`${p}[${e.isError ? "出错" : "结果"} ${clip(e.content.map((c) => (c.type === "text" ? c.text : "[图片]")).join(" "))}]`));
      break;
    case "llm/response": {
      // 当前对话是流式显示的；别的线只显示它说的话
      const text = e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
      if (!isCurrent(k) && text) print(dim(`${p}${clip(text, 300)}`));
      break;
    }
    case "inbox/received":
      if (e.source !== "owner") print(dim(`${p}[${e.source === "schedule" ? "定时任务到点" : `收到 ${e.source}`}] ${clip(e.text)}`));
      break;
    case "approval/requested": {
      const n = ++cardNo;
      pendingApprovals.push({ thread: t, seq: e.seq, n });
      // 建分身的做法说明会成为它长期的提示词：整段给主人看，不截断
      const args = e.name === "persona_propose" ? JSON.stringify(e.args, null, 2) : clip(JSON.stringify(e.args), 200);
      const how = pendingApprovals.length > 1 ? `现在有 ${pendingApprovals.length} 张卡在等，回 y ${n} / a ${n} / n ${n}` : "回 y 这次允许 / a 以后都允许 / n 拒绝";
      print(yellow(`${p}[需要你确认 #${n}] ${e.name} ${args}\n  原因：${e.reason}\n  ${how}`));
      break;
    }
    case "approval/answered": {
      const i = pendingApprovals.findIndex((a) => a.thread === t && a.seq === e.requestSeq);
      if (i >= 0) pendingApprovals.splice(i, 1);
      if (e.choice === "expired") print(dim(`${p}[审批过期，按拒绝处理]`));
      break;
    }
    case "context/cleared":
      print(dim(`${p}[压缩：清理了 ${e.seqs.length} 条旧工具输出]`));
      break;
    case "context/compacted":
      print(dim(`${p}[压缩：写了摘要${e.fallback ? "（兜底记录）" : ""}，从 #${e.firstKeptSeq} 起原样保留]`));
      break;
    case "turn/end":
      busy.delete(label(k));
      print(dim(`${p}[本轮结束：${e.stop}${e.error ? ` ${clip(e.error)}` : ""}]`));
      break;
  }
}

// ---------- 一家子 ----------
/** 每条线配什么工具：主人线全套；替人干活的线没有定时和 remember；后台小助手只有干活的工具。 */
async function toolsFor(key: ThreadKey, info: OpenInfo): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = [...basicTools(), ...webTools()];
  if (info.kind === "spawn") return tools;
  tools.push(historySearchTool(index));
  if (mem) tools.push(memorySearchTool({ mem, index }));
  if (info.kind === "owner") {
    const scheduler = await createScheduler({
      path: join(data, key.persona, "jobs.json"),
      // 到点投进这个分身和主人的私聊：来源 schedule，msgId 防止重启后重复触发
      deliver: async (d) => (await home.thread(ownerKey(key.persona))).send(d.text, { source: "schedule", msgId: d.msgId }),
    });
    scheduler.start();
    tools.push(routineTool(scheduler), rememberTool({ root: memRoot }));
  }
  if (info.allowDelegate) tools.push(delegateTool(home));
  tools.push(spawnTool(home));
  if (key.persona === MAIN) {
    if (info.kind === "owner") tools.push(personaProposeTool({ root: personasRoot }));
  } else tools.push(reportTool(home));
  return tools;
}

const home = await createHousehold({
  root: personasRoot,
  dataDir: data,
  timezone: tz,
  onUrgent: (from, text) => print(yellow(`[急·${from}] ${text}`)),
  async open(key, info) {
    await mkdir(join(data, key.persona), { recursive: true });
    const log = await openJsonlEventLog(join(data, key.persona, `${key.thread}.jsonl`), key);
    index.sync(await log.readAll()); // 补上索引里还没有的（插入已有的会跳过）
    const tools = await toolsFor(key, info);
    if (planResume(await log.readAll(), (n) => tools.find((t) => t.tool.name === n)?.idempotent ?? false).kind !== "clean")
      print(dim(`${tag(key)}[上次有一轮没跑完，先接着跑完]`));
    const who = `## 你是谁\n你是分身「${info.persona.name}」（id ${info.persona.id}）。${key.persona === MAIN ? "你是主分身，主人日常只跟你说话；别的分身交回的结果和汇报由你决定要不要、怎么转告主人。" : "主人日常跟主分身 main 说话；要让主人知道的事用 report 交给 main，急事设 urgent。"}`;
    const t = await createThread({
      log,
      llm,
      tools,
      systemPrompt: () =>
        [BASE_PROMPT, info.kind === "owner" ? OWNER_PROMPT : "", who, info.persona.instructions ? `## 做法说明\n${info.persona.instructions}` : "", info.allowDelegate ? householdDirectory(home, key.persona) : "", directory(key)]
          .filter(Boolean)
          .join("\n\n"),
      cwd: process.cwd(),
      budget: info.budget,
      ...(info.persona.tools ? { profile: { tools: [...info.persona.tools, "group:history", "group:persona"] } } : {}),
    });
    memories.push(attachMemory(t, key, { index, mem: info.kind === "spawn" ? undefined : mem, onError: (err) => print(dim(`[记忆出错：${clip(String(err))}]`)) }));
    t.subscribe((e) => {
      if (e.type === "delta" && e.delta.kind === "text" && isCurrent(key)) {
        process.stdout.write(e.delta.delta);
        midLine = !e.delta.delta.endsWith("\n");
      } else if (e.type === "logged") show(key, t, e.event);
    });
    return { runner: t, readAll: () => log.readAll() };
  },
});
// 每个分身和主人的私聊都开起来：定时任务才会到点触发，上次没跑完的也会接着跑
for (const p of home.personas()) await home.thread(ownerKey(p.id));

let lastSend: Promise<unknown> = Promise.resolve(); // 管道输入：输入结束时最后一条可能还没落盘
const quit = async () => {
  await lastSend;
  await home.settled().catch((err) => print(dim(`[有活没等到做完就退出了：${err instanceof Error ? err.message : err}]`))); // 派出去的活做完、结果送回、所有线停下
  await Promise.all(memories.map((m) => m.flush()));
  if (mem && worker) {
    print(dim("[等长期记忆把这次的对话整理完…]"));
    if (!(await mem.waitDrained().catch(() => false))) print(dim("[长期记忆等了一分钟还没整理完就退出了，这一段可能没记进去]"));
  }
  await worker?.stop();
  process.exit(0);
};

const help = `普通一行=插话，">>"开头=排队，Ctrl+C 中断，连按两次退出。/to <分身> 切换，/new <id> <名字> <做法说明> 开分身，/list 看分身。`;
console.log(dim(`Retinuum · ${values.model} · 数据 ${data} · 长期记忆 ${worker ? "开" : "关"}\n${help}`));
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let lastInt = 0;
rl.on("SIGINT", async () => {
  if (Date.now() - lastInt < 2000) void quit();
  lastInt = Date.now();
  const running = busy.has(label(ownerKey(current)));
  if (running) (await home.thread(ownerKey(current))).abort();
  print(dim(running ? "[已中断本轮；再按一次 Ctrl+C 退出]" : "[再按一次 Ctrl+C 退出]"));
});

async function command(text: string) {
  const [cmd, id, name, ...rest] = text.split(/\s+/);
  if (cmd === "/list") {
    for (const p of home.personas()) print(`${p.id === current ? "→" : " "} ${p.id}（${p.name}）${p.instructions ? `：${clip(p.instructions, 60)}` : ""}`);
  } else if (cmd === "/to") {
    if (!id || !home.personas().some((p) => p.id === id)) return print(dim(`[没有分身 ${id ?? ""}，/list 看有哪些]`));
    current = id;
    await home.thread(ownerKey(id));
    print(dim(`[现在和 ${id} 说话]`));
  } else if (cmd === "/new") {
    if (!id || !name) return print(dim("[用法：/new <id> <名字> <做法说明>]"));
    try {
      createPersona(personasRoot, { id, name, instructions: rest.join(" ") });
      await home.thread(ownerKey(id));
      print(dim(`[分身 ${id}（${name}）建好了；/to ${id} 和它说话，或让 main 派活给它]`));
    } catch (err) {
      print(dim(`[${err instanceof Error ? err.message : err}]`));
    }
  } else print(dim(`[不认识的命令。${help}]`));
}

rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  const choice = { y: "once", a: "always", n: "deny" } as const;
  const m = /^([yan])(?:\s+#?(\d+))?$/i.exec(text);
  if (m && pendingApprovals.length > 0) {
    const c = choice[m[1]!.toLowerCase() as keyof typeof choice];
    const a = m[2] ? pendingApprovals.find((x) => x.n === Number(m[2])) : pendingApprovals.length === 1 ? pendingApprovals[0] : undefined;
    if (!a) return print(dim(`[有 ${pendingApprovals.length} 张卡在等（${pendingApprovals.map((x) => `#${x.n}`).join(" ")}），回 y <编号> 指明是哪张]`));
    a.thread.answer(a.seq, c);
    return;
  }
  if (text.startsWith("/")) {
    lastSend = lastSend.then(() => command(text));
    return;
  }
  const followUp = text.startsWith(">>");
  lastSend = lastSend.then(async () => (await home.thread(ownerKey(current))).send(followUp ? text.slice(2).trim() : text, followUp ? { mode: "followUp" } : {}));
});
rl.on("close", () => void quit()); // 输入结束（比如用管道喂进来）：等都跑完再退出
