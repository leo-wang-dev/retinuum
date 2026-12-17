/**
 * 终端里和一家子分身对话：pnpm chat [--data ./data] [--model bailian/deepseek-v4.1-flash]
 * 模型也可用环境变量 RETINUUM_MODEL 指定；API key 从环境变量读（百炼用 DASHSCOPE_API_KEY）。
 * 普通一行 = 插话（steer）；">>" 开头 = 排队（followUp）；Ctrl+C 一次中断本轮，两秒内连按两次退出。
 * 分身：默认和 main 说话；/to <id> 切过去单聊，/new <id> <做法> 开一个，/list 看有哪些。
 *   一个分身就是 data/personas/<id>/AGENT.md（它的做法，可手改；分身自己写出这个文件也就建了一个）；日志、定时任务在 data/threads/<id>/。
 *   预算每天 $5，整个一家子合起来算。
 *   分身之间用 send 发消息；别的分身发来的消息进它和你的私聊，它的回复你都看得到。
 * 进程被杀后用同一个 --data 重启，会先把没跑完的一轮跑完。
 * --sandbox：bash 命令跑在系统沙箱里（默认不开）。联过网的命令输出按外部内容对待；非主人的线看不到主人的数据、不能联网。
 *   RETINUUM_VAULT="GITHUB_TOKEN=api.github.com; …"：这些密钥在沙箱里只是替身，发往所列 host 时才换成真值；
 *   别的名字像密钥的环境变量（…_KEY/_TOKEN/_SECRET/_PASSWORD）沙箱里拿不到。不开沙箱时这个设置不起作用。
 * 网页搜索要环境变量 TAVILY_API_KEY。要主人确认的工具调用会显示审批卡，回 y（这次允许）/ a（以后都允许）/ n（拒绝）。
 * 记忆：data/index.db（原始消息全文检索）、data/memory/（记忆文件，分身自己改，也可手改）、data/claude-mem/（长期记忆）。
 * claude-mem 要装 bun（或用 RETINUUM_BUN 指定）和 DASHSCOPE_API_KEY；起不来就不带 memory_search 继续。--no-claude-mem 关掉。
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createLlmClient, loadModels, openJsonlEventLog, resolveModel, type HarnessEvent, type ThreadKey } from "@retinuum/core";
import { createThread, planResume, type ThreadRunner } from "@retinuum/loop";
import { attachMemory, createClaudeMem, historySearchTool, memoryDirectory, memorySearchTool, openMemoryIndex, startClaudeMem, type ClaudeMemWorker } from "@retinuum/memory";
import { createHousehold, createPersona, householdFacts, MAIN, sendTool, skillsDirectory } from "@retinuum/persona";
import { createScheduler, routineTool } from "@retinuum/schedule";
import { createSandbox, parseVault } from "@retinuum/sandbox";
import { basicTools } from "@retinuum/tools-basic";
import { webTools } from "@retinuum/tools-web";

const { values } = parseArgs({
  options: {
    data: { type: "string", default: "./data" },
    model: { type: "string", default: process.env.RETINUUM_MODEL ?? "bailian/deepseek-v4.1-flash" },
    "no-claude-mem": { type: "boolean", default: false },
    sandbox: { type: "boolean", default: false },
  },
});

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
// 只写事实：工具怎么用写在各自的说明里，怎么做交给模型
const BASE_PROMPT = `你运行在 Retinuum 上，是主人的私人助理。主人说中文，喜欢先结论后细节、简洁；主人在 ${tz} 时区。这台机器的工作目录是 ${process.cwd()}。`;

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

const index = openMemoryIndex(join(data, "index.db"));
const memRoot = join(data, "memory");
const directory = memoryDirectory({ root: memRoot });
const skills = skillsDirectory({ root: personasRoot });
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
const vault = values.sandbox ? parseVault(process.env.RETINUUM_VAULT) : [];
if (!values.sandbox && process.env.RETINUUM_VAULT) console.error("RETINUUM_VAULT 只在开了 --sandbox 时起作用，这次没开");
// 主人要了沙箱却起不来：不退回不隔离的跑法，直接退出
const box = values.sandbox
  ? await createSandbox({ dataDir: data, workRoot: join(data, "work"), vault }).catch((err) => {
      console.error(`沙箱起不来：${err instanceof Error ? err.message : err}`);
      process.exit(1);
    })
  : undefined;
// 被 kill / 关终端时走正常 exit，让启动器带走 claude-mem（默认处理不触发 exit 事件）
for (const sig of ["SIGTERM", "SIGHUP"] as const) process.once(sig, () => process.exit(128 + (sig === "SIGTERM" ? 15 : 1)));
// 开了沙箱：告诉模型命令在哪跑、能用哪些密钥（事实，不是规则）
const SANDBOX_FACTS = box
  ? [
      "bash 命令跑在沙箱里：联网经代理，联过网的命令输出按外部内容对待。",
      ...vault.map((v) => `命令里可以用 $${v.name}：沙箱里是替身，发往 ${v.hosts.join("、")} 时才换成真值。`),
    ].join("\n")
  : "";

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
      // 写文件的卡整段给主人看：写的可能是分身的做法（AGENT.md），会成为它长期的提示词
      const args = e.name === "write" || e.name === "edit" ? JSON.stringify(e.args, null, 2) : clip(JSON.stringify(e.args), 200);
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
const home = createHousehold({
  root: personasRoot,
  timezone: tz,
  onLimit: (text) => print(yellow(`[提醒] ${text}`)),
  async open(key, persona) {
    // 每个分身的日志、定时任务放 data/threads/<id>/：分身 id 是模型起的，不能撞上 data 下面别的目录
    const dir = join(data, "threads", key.persona);
    await mkdir(dir, { recursive: true });
    const log = await openJsonlEventLog(join(dir, `${key.thread}.jsonl`), key);
    index.sync(await log.readAll()); // 补上索引里还没有的（插入已有的会跳过）
    const scheduler = await createScheduler({
      path: join(dir, "jobs.json"),
      // 到点投进这个分身和主人的私聊：来源 schedule，msgId 防止重启后重复触发
      deliver: async (d) => (await home.thread(key)).send(d.text, { source: "schedule", msgId: d.msgId }),
    });
    scheduler.start();
    const tools = [...basicTools({ wrap: box?.wrap, confine: box?.confine }), ...webTools(), historySearchTool(index), ...(mem ? [memorySearchTool({ mem, index })] : []), routineTool(scheduler), sendTool(home)];
    if (planResume(await log.readAll(), (n) => tools.find((t) => t.tool.name === n)?.idempotent ?? false).kind !== "clean")
      print(dim(`${tag(key)}[上次有一轮没跑完，先接着跑完]`));
    const t = await createThread({
      log,
      llm,
      tools,
      systemPrompt: () => [BASE_PROMPT, SANDBOX_FACTS, householdFacts(home, personasRoot, persona.id), skills(key), directory(key)].filter(Boolean).join("\n\n"),
      cwd: process.cwd(),
      timezone: tz,
      // 预算按整个一家子算：分身是模型随时能建的，按分身给额度等于没有上限
      budget: { dailyUsd: 5, timezone: tz, spentToday: () => home.spentToday() },
    });
    memories.push(attachMemory(t, key, { index, mem, onError: (err) => print(dim(`[记忆出错：${clip(String(err))}]`)) }));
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
for (const p of home.personas()) await home.thread(home.ownerDm(p.id));

let lastSend: Promise<unknown> = Promise.resolve(); // 管道输入：输入结束时最后一条可能还没落盘
const quit = async () => {
  await lastSend;
  await home.settled(); // 分身之间的消息都送到、所有线停下
  await Promise.all(memories.map((m) => m.flush()));
  if (mem && worker) {
    print(dim("[等长期记忆把这次的对话整理完…]"));
    if (!(await mem.waitDrained().catch(() => false))) print(dim("[长期记忆等了一分钟还没整理完就退出了，这一段可能没记进去]"));
  }
  await worker?.stop();
  await box?.stop();
  process.exit(0);
};

const help = `普通一行=插话，">>"开头=排队，Ctrl+C 中断，连按两次退出。/to <分身> 切换，/new <id> <做法> 开分身，/list 看分身。`;
console.log(dim(`Retinuum · ${values.model} · 数据 ${data} · 长期记忆 ${worker ? "开" : "关"} · 沙箱 ${box ? "开" : "关"}\n${help}`));
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let lastInt = 0;
rl.on("SIGINT", async () => {
  if (Date.now() - lastInt < 2000) void quit();
  lastInt = Date.now();
  const running = busy.has(label(home.ownerDm(current)));
  if (running) (await home.thread(home.ownerDm(current))).abort();
  print(dim(running ? "[已中断本轮；再按一次 Ctrl+C 退出]" : "[再按一次 Ctrl+C 退出]"));
});

async function command(text: string) {
  const [cmd, id, ...rest] = text.split(/\s+/);
  if (cmd === "/list") {
    for (const p of home.personas()) print(`${p.id === current ? "→" : " "} ${p.id}${p.instructions ? `：${clip(p.instructions, 60)}` : ""}`);
  } else if (cmd === "/to") {
    if (!id || !home.personas().some((p) => p.id === id)) return print(dim(`[没有分身 ${id ?? ""}，/list 看有哪些]`));
    current = id;
    await home.thread(home.ownerDm(id));
    print(dim(`[现在和 ${id} 说话]`));
  } else if (cmd === "/new") {
    if (!id) return print(dim("[用法：/new <id> <做法>]"));
    try {
      createPersona(personasRoot, id, rest.join(" "));
      await home.thread(home.ownerDm(id));
      print(dim(`[分身 ${id} 建好了；/to ${id} 和它说话，或让 main 找它]`));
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
  lastSend = lastSend.then(async () => (await home.thread(home.ownerDm(current))).send(followUp ? text.slice(2).trim() : text, followUp ? { mode: "followUp" } : {}));
});
rl.on("close", () => void quit()); // 输入结束（比如用管道喂进来）：等都跑完再退出
