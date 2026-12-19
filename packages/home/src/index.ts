/**
 * 一家子分身跑起来的样子：分身、定时任务、记忆、沙箱、审批，全在这里接好。
 * 终端程序在进程里直接用它；网关常驻跑它，再让客户端（终端、渠道）经 WebSocket 连进来。
 * 对外只有事件流和几个动作，怎么显示、往哪送由用它的人决定。
 */
import { linkSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openJsonlEventLog, readJsonFile, writeJsonFile, type ApprovalChoice, type EventLog, type HarnessEvent, type InboxSource, type LlmClient, type LlmDelta, type StopReason, type ThreadKey } from "@retinuum/core";
import { createThread, isIdempotent, matches, planResume, spentToday, type SendOptions, type ThreadRunner, type ToolDefinition } from "@retinuum/loop";
import { attachMemory, createClaudeMem, historySearchTool, memoryDirectory, memorySearchTool, openMemoryIndex, startClaudeMem, type ClaudeMemWorker } from "@retinuum/memory";
import { createHousehold, createPersona, guardPersonaConfig, guardSkills, householdFacts, readPersonaConfig, sendTool, skillsDirectory, writePersonaConfig, type Persona, type PersonaConfig } from "@retinuum/persona";
import { createSandbox, type VaultEntry } from "@retinuum/sandbox";
import { createScheduler, routineTool } from "@retinuum/schedule";
import { basicTools, SENT_FILE_PREFIX } from "@retinuum/tools-basic";
import { webTools } from "@retinuum/tools-web";
import { deviceTool, type Devices } from "./devices.ts";
import { createVault, openVault, type Vault, type VaultStore } from "./vault.ts";
import type { ChannelStatus } from "./connectors.ts";

export interface HomeOptions {
  data: string;
  llm: LlmClient;
  timezone?: string;
  /** 主人的 id（owner 线的 trust.id）。 */
  ownerId?: string;
  /** 命令和文件工具的工作目录。 */
  cwd?: string;
  /** 每天的预算（整个一家子合起来），默认 $5。 */
  dailyUsd?: number;
  /** 长期记忆（claude-mem）：给了就试着起，起不来就不带它继续。 */
  claudeMem?: { port: number; bun?: string; llm: { baseUrl: string; apiKey: string; model: string } };
  /** 沙箱：给了就开，起不来就抛错（不退回不隔离的跑法）。 */
  sandbox?: { vault: VaultEntry[] };
  /** 密钥仓库存在哪：默认 macOS 用钥匙串、别的系统用加密文件（见 vault.ts）。 */
  vault?: VaultStore;
  /** 测试用：换掉默认的工具（web 等）。 */
  tools?: (base: ToolDefinition[]) => ToolDefinition[];
  /** 设备节点（网关的 node 连接）：给了就在主人域的线上提供 device 工具。 */
  devices?: Devices;
  /** 测试用：收件箱的合并等待。 */
  inbox?: { debounceMs: number };
}

/** 一条要主人回答的审批。n：给人看、给人回的编号（终端和各渠道一样，重启后接着编）。 */
export interface Approval {
  n: number;
  key: ThreadKey;
  seq: number;
  name: string;
  args: unknown;
  reason: string;
}

/**
 * 一轮做完了：这一轮收到了哪些消息（渠道据 msgId 找回复给谁）、最终回复是什么。
 * 从日志算出来的，重启后续跑完的一轮也一样有；渠道不用自己记。
 */
export interface TurnDone {
  /** <分身>/<线>#<turn/end 的编号>：渠道据此判断发过没有。 */
  id: string;
  key: ThreadKey;
  msgIds: string[];
  sources: InboxSource[];
  /** 这一轮最后一次模型回复里的文字（没有就是空：不拿中途的「我先查一下」顶替）。 */
  text: string;
  /** 这一轮用 send_file 附上的文件（绝对路径），随回复发出。 */
  files: string[];
  stop: StopReason;
}

/** 只有一轮是「主人私聊里没人说话、定时任务或别的分身来信引起的、有东西可推」时，渠道才推给主人。 */
export function isProactive(t: TurnDone): boolean {
  return t.key.trust.kind === "owner" && t.key.thread === "owner-dm" && t.sources.length > 0 && t.sources.every((s) => s !== "owner" && s !== "channel") && (!!t.text || (t.files ?? []).length > 0);
}

/**
 * 记下做完的一轮（网关和客户端同一个规则）：普通的留最近 200 个；要推给主人的另留最近 500 个，
 * 渠道都不在时欠着的推送不会被忙的群挤出去（12-19 整体审查 #12）。
 */
export function keepTurn(list: TurnDone[], t: TurnDone): void {
  list.push(t);
  const kind = isProactive(t);
  const same = list.filter((x) => isProactive(x) === kind);
  if (same.length > (kind ? 500 : 200)) list.splice(list.indexOf(same[0]!), 1);
}

/** 从一条线的日志算出做完的一轮（turn/end 是这一轮的结尾）。 */
export function turnOf(key: ThreadKey, end: Extract<HarnessEvent, { type: "turn/end" }>, all: HarnessEvent[]): TurnDone {
  const inTurn = all.filter((e) => e.turn === end.turn);
  const received = inTurn.filter((e): e is Extract<HarnessEvent, { type: "inbox/received" }> => e.type === "inbox/received");
  const queued = new Map(all.filter((e) => e.type === "inbox/queued").map((e) => [e.seq, e as Extract<HarnessEvent, { type: "inbox/queued" }>]));
  const last = inTurn.findLast((e) => e.type === "llm/response");
  const text = last?.type === "llm/response" ? last.message.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim() : "";
  return {
    id: `${key.persona}/${key.thread}#${end.seq}`,
    key,
    msgIds: received.map((e) => (e.queuedSeq !== undefined ? queued.get(e.queuedSeq)?.msgId : undefined)).filter((x): x is string => !!x),
    sources: received.map((e) => e.source),
    text,
    files: [
      ...new Set(
        inTurn.flatMap((e) =>
          e.type === "tool/result" && e.name === "send_file" && !e.isError ? e.content.flatMap((c) => (c.type === "text" && c.text.startsWith(SENT_FILE_PREFIX) ? [c.text.slice(SENT_FILE_PREFIX.length)] : [])) : [],
        ),
      ),
    ],
    stop: end.stop,
  };
}

/** 网关给的审批结果：没批上时 was 是这张卡实际的结果（别处先答了、过期了…），查不到就没有。 */
export type AnswerResult = { ok: true } | { ok: false; was?: ApprovalChoice };

export type HomeEvent =
  | { type: "turn-done"; turn: TurnDone }
  /** 有一条新的审批要主人回答（带编号；紧跟在它的 approval/requested 事件后面）。 */
  | { type: "approval"; approval: Approval }
  | { type: "event"; key: ThreadKey; event: HarnessEvent }
  | { type: "delta"; key: ThreadKey; delta: LlmDelta }
  /** key：只关一条线的提醒（给 adapter 的「在等主人批」）；没有就是全家的。 */
  | { type: "notice"; text: string; key?: ThreadKey }
  | { type: "resuming"; key: ThreadKey };

export interface Home {
  personas(): Persona[];
  ownerDm(persona: string): ThreadKey;
  newPersona(id: string, instructions: string): Promise<void>;
  /** 投一条消息进某条线（没开就开出来）。 */
  send(key: ThreadKey, text: string, opts?: SendOptions): Promise<boolean>;
  /** 回答审批；没有在等的返回 false。经网关时按本地记的「在等」先回答，不等网关（要准话用 answerAsync）。 */
  answer(key: ThreadKey, seq: number, choice: "once" | "always" | "deny"): boolean;
  /** 回答审批，结果以网关（Home 本身）为准：卡已过期、别的渠道先答了，都如实说。 */
  answerAsync(key: ThreadKey, seq: number, choice: "once" | "always" | "deny"): Promise<AnswerResult>;
  abort(key: ThreadKey): Promise<void>;
  /** 正在等主人回答的审批（后连上来的客户端用它补上卡片）。 */
  pending(): Approval[];
  /** 数据目录（网关的；渠道据此核对 --data）。 */
  dataDir?: string;
  /** 今天一家子花了多少、每天上限多少（控制台显示）。 */
  spend?(): Promise<{ todayUsd: number; dailyUsd: number }>;
  /** 分身各自的设置（工具白名单、每天预算）：只有主人经网关改。给了 set 就先改（null 去掉一项）；返回改完的和它今天花了多少。 */
  personaConfig?(persona: string, set?: { tools?: string[] | null; dailyUsd?: number | null }): Promise<PersonaConfig & { todayUsd: number }>;
  /** 渠道连接器自报状态（经网关连的才有：控制台「渠道」页看得到）。 */
  channelStatus?(s: ChannelStatus): void;
  /** 密钥仓库（主人经网关录入、列出、删除；值不回显）。 */
  vault?: Pick<Vault, "backend" | "list" | "set" | "delete">;
  /** 最近做完的轮（最近 200 个，加上最近 500 个要推给主人的）：渠道重启后据此补发没发出去的回复。 */
  recentTurns(): TurnDone[];
  subscribe(fn: (e: HomeEvent) => void): () => void;
  readonly memory: boolean;
  readonly sandbox: boolean;
  /** 分身之间的消息都送到、所有线停下，记忆整理完，再关掉后台进程。 */
  stop(): Promise<void>;
}

/**
 * 一个数据目录同时只能有一家子在跑：两个进程写同一份日志，编号会撞、日志会坏
 * （12-19 整体测试：硬杀的只是 npx 外壳，真正的网关还活着，重启的那个和它一起写）。
 * 锁文件里是进程号；那个进程已经不在了（上次被硬杀）就接管。
 */
const heldLocks = new Set<string>();
export function lockData(data: string): () => void {
  const file = join(data, "home.lock");
  for (let i = 0; i < 2; i++) {
    try {
      // 先写好临时文件再 link 过去：link 是原子的「不存在才建」，锁文件不会出现空的（写到一半掉电）
      const tmp = `${file}.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, String(process.pid));
      try {
        linkSync(tmp, file);
      } finally {
        unlinkSync(tmp);
      }
      heldLocks.add(file);
      return () => {
        heldLocks.delete(file);
        try {
          if (readFileSync(file, "utf8") === String(process.pid)) unlinkSync(file);
        } catch {
          // 已经没了
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number(readFileSync(file, "utf8"));
      let alive = false;
      // 记的是自己的进程号、但不是这个进程拿的锁：容器重启后进程号又排到了一样的，是上次留下的
      if (Number.isInteger(pid) && pid > 0 && !(pid === process.pid && !heldLocks.has(file)))
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (e) {
          alive = (e as NodeJS.ErrnoException).code === "EPERM";
        }
      if (alive) throw new Error(`数据目录 ${data} 已经有一个在跑（进程 ${pid}）；同一个数据目录只能开一个`);
      unlinkSync(file); // 上次的进程已经不在了
    }
  }
  throw new Error(`数据目录 ${data} 的锁拿不到`);
}

const same = (a: ThreadKey, b: ThreadKey) => a.persona === b.persona && a.thread === b.thread;

/** 这条对话是什么（事实）：群聊、访客私聊里说话的不是主人，回复谁看得到；主人的记忆和技能在这里不提供。 */
export function threadFacts(key: ThreadKey): string {
  if (key.trust.kind === "group") return `## 这条对话\n这是群聊（${key.trust.id}）：说话的是群里的人，不是主人（主人说的话会标「主人」）；你的回复群里的人都看得到；这一轮最后的回复没有文字时，群里什么也收不到。主人的记忆和你的技能在这里不提供。`;
  if (key.trust.kind === "visitor") return `## 这条对话\n这是访客私聊（${key.trust.id}）：对方不是主人，你的回复只有对方看得到。主人的记忆和你的技能在这里不提供。`;
  return "";
}

export async function startHome(o: HomeOptions): Promise<Home> {
  const tz = o.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cwd = o.cwd ?? process.cwd();
  const personasRoot = join(o.data, "personas");
  await mkdir(o.data, { recursive: true });
  const releaseLock = lockData(o.data);
  const listeners = new Set<(e: HomeEvent) => void>();
  const emit = (e: HomeEvent) => {
    // 一个订阅者出错（比如渠道写盘失败）不能连累发事件的那条线
    for (const fn of listeners)
      try {
        fn(e);
      } catch (err) {
        console.error(`事件订阅出错：${err instanceof Error ? err.message : err}`);
      }
  };
  // 启动时的提醒（长期记忆没起来等）发出时还没人订阅：打到终端，不能悄悄丢掉
  const notice = (text: string) => (listeners.size ? emit({ type: "notice", text }) : console.error(`[提醒] ${text}`));

  const index = openMemoryIndex(join(o.data, "index.db"));
  const directory = memoryDirectory({ root: join(o.data, "memory") });
  const skills = skillsDirectory({ root: personasRoot });
  let worker: ClaudeMemWorker | undefined;
  if (o.claudeMem) {
    try {
      worker = await startClaudeMem({ dataDir: join(o.data, "claude-mem"), ...o.claudeMem });
    } catch (err) {
      notice(`claude-mem 没起来，先不带长期记忆：${err instanceof Error ? err.message : err}`);
    }
  }
  const mem = worker && createClaudeMem({ baseUrl: worker.baseUrl });
  const vault = createVault(o.vault ?? openVault(o.data), { data: o.data, timezone: tz, log: notice });
  const box = o.sandbox ? await createSandbox({ dataDir: o.data, workRoot: join(o.data, "work"), vault: o.sandbox.vault }) : undefined;

  // 只写事实：工具怎么用写在各自的说明里，怎么做交给模型
  const BASE_PROMPT = `你运行在 Retinuum 上，是主人的私人助理。主人说中文，喜欢先结论后细节、简洁；主人在 ${tz} 时区。这台机器的工作目录是 ${cwd}。`;
  // 开了沙箱：告诉模型命令在哪跑、能用哪些密钥（事实，不是规则）
  const SANDBOX_FACTS = box
    ? [
        "bash 命令跑在沙箱里：联网经代理，联过网的命令输出按外部内容对待。",
        ...o.sandbox!.vault.map((v) => `命令里可以用 $${v.name}：沙箱里是替身，发往 ${v.hosts.join("、")} 时才换成真值。`),
      ].join("\n")
    : "";

  // 今天的花费从日志算（预算按整个一家子）：开着的线读内存里的日志；没开的线（重启后没人再开的群线、访客线）
  // 启动时扫一遍今天改过的日志文件记下来（它们不开就不会再花钱）
  const logs = new Map<string, EventLog>();
  const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
  const closed = new Map<string, { day: string; usd: number }>();
  const threadsRoot = join(o.data, "threads");
  const list = (dir: string) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  for (const persona of list(threadsRoot))
    for (const f of list(join(threadsRoot, persona))) {
      const file = join(threadsRoot, persona, f);
      if (!f.endsWith(".jsonl")) continue;
      // 只读普通文件（管道一读就卡住启动）；断了的链接、读不了的跳过，记一笔：这里抛错网关就起不来
      let text: string;
      try {
        const st = statSync(file);
        if (!st.isFile() || day(st.mtime) !== day(new Date())) continue; // 今天没写过就没有今天的花费
        text = readFileSync(file, "utf8");
      } catch (err) {
        notice(`算今天花费时跳过读不了的 ${file}：${err instanceof Error ? err.message : err}`);
        continue;
      }
      const events = text
        .split("\n")
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as HarnessEvent];
          } catch {
            return [];
          }
        });
      closed.set(`${persona}/${f.slice(0, -".jsonl".length)}`, { day: day(new Date()), usd: spentToday(events, tz, new Date()) });
    }
  // persona：只算这个分身的线（它自己的预算）
  const spent = async (persona?: string) => {
    const now = new Date();
    const mine = (k: string) => persona === undefined || k.startsWith(`${persona}/`);
    let usd = 0;
    for (const [k, l] of logs) if (mine(k)) usd += spentToday(await l.readAll(), tz, now);
    for (const [k, c] of closed) if (mine(k) && !logs.has(k) && c.day === day(now)) usd += c.usd;
    return usd;
  };

  const approvals: Approval[] = [];
  // 答过的卡是什么结果（答了到 approval/answered 落盘之间有一小段，这段里再答也要说得出结果）
  // 只留最近 500 个（之后再答靠日志里的 approval/answered），不然跑久了一直涨
  const decided = new Map<string, ApprovalChoice>();
  const remember = (k: string, choice: ApprovalChoice) => {
    decided.set(k, choice);
    if (decided.size > 500) decided.delete(decided.keys().next().value!);
  };
  // 最近做完的轮存盘：网关重启后渠道照样能补发
  const recentFile = join(o.data, "recent-turns.json");
  const recent: TurnDone[] = (() => {
    try {
      return readJsonFile<TurnDone[]>(recentFile, () => [], notice);
    } catch {
      return [];
    }
  })();
  // 审批编号存盘：重启后接着编，旧卡上的编号不会撞上新卡
  const counterFile = join(o.data, "approvals.json");
  let nextApproval = readJsonFile<{ next?: number }>(counterFile, () => ({}), notice).next ?? 1;
  const schedulers = new Map<string, ReturnType<typeof createScheduler>>();
  const schedulerOf = (persona: string, dir: string) => {
    let s = schedulers.get(persona);
    if (!s) {
      s = createScheduler({
        path: join(dir, "jobs.json"),
        // 到点投进这个分身和主人的私聊：来源 schedule，msgId 防止重启后重复触发
        deliver: async (d) => (await home.thread(home.ownerDm(persona))).send(d.text, { source: "schedule", msgId: d.msgId }),
      }).then((x) => (x.start(), x));
      schedulers.set(persona, s);
    }
    return s;
  };
  const runners = new Map<string, ThreadRunner>();
  const memories: { flush(): Promise<void> }[] = [];

  const home = createHousehold({
    root: personasRoot,
    timezone: tz,
    ownerId: o.ownerId,
    onLimit: (text) => notice(text),
    async open(key, persona) {
      // 每个分身的日志、定时任务放 data/threads/<id>/：分身 id 是模型起的，不能撞上 data 下面别的目录
      const dir = join(o.data, "threads", key.persona);
      await mkdir(dir, { recursive: true });
      const log = await openJsonlEventLog(join(dir, `${key.thread}.jsonl`), key);
      logs.set(`${key.persona}/${key.thread}`, log);
      index.sync(await log.readAll()); // 补上索引里还没有的（插入已有的会跳过）
      // 每个分身一个定时器（它的群聊、私聊共用一份 jobs.json；一条线一个会重复触发）
      const scheduler = await schedulerOf(key.persona, dir);
      const base = [...guardPersonaConfig(guardSkills(basicTools({ wrap: box?.wrap, confine: box?.confine }), personasRoot), personasRoot), ...webTools(), historySearchTool(index), ...(mem ? [memorySearchTool({ mem, index })] : []), routineTool(scheduler), sendTool(home), ...(o.devices && key.trust.kind === "owner" ? [deviceTool(o.devices)] : [])];
      // 分身的工具白名单（主人定的）：开线时只给清单里的工具；之后收紧的，由下面的权限档案每次调用时拦住
      const conf = () => readPersonaConfig(personasRoot, key.persona);
      const allowed = conf().tools;
      // 再套上密钥仓库：参数里的 {{vault:名字}} 执行时换真值，输出里的真值换回引用
      const tools = vault.wrapTools((o.tools ? o.tools(base) : base).filter((t) => !allowed || matches(allowed, t.tool.name)));
      if (planResume(await log.readAll(), (n, args) => isIdempotent(tools.find((t) => t.tool.name === n), args)).kind !== "clean") emit({ type: "resuming", key });
      const t = await createThread({
        log,
        llm: o.llm,
        tools,
        systemPrompt: () => [BASE_PROMPT, SANDBOX_FACTS, vault.facts(key), householdFacts(home, personasRoot, persona.id), threadFacts(key), skills(key), directory(key)].filter(Boolean).join("\n\n"),
        cwd,
        timezone: tz,
        // 预算按整个一家子算（分身是模型随时能建的，按分身给额度等于没有上限）；主人给某个分身另设的额度在这之内再管一层
        budget: [
          { dailyUsd: o.dailyUsd ?? 5, timezone: tz, spentToday: () => spent() },
          { get dailyUsd() { return conf().dailyUsd ?? Infinity; }, timezone: tz, spentToday: () => spent(key.persona) },
        ],
        // 每次调用时读设置：主人收紧的工具清单立刻生效。history_read 总在（清理和摘要的占位要靠它取回原文）
        profile: { get tools() { return [...(conf().tools ?? ["*"]), "history_read"]; } },
        ...(o.inbox ? { inbox: { ...o.inbox, maxWaitMs: 2_000, maxPerTurn: 20 } } : {}),
      });
      memories.push(attachMemory(t, key, { log, index, mem, onError: (err) => notice(`记忆出错：${String(err).slice(0, 200)}`) }));
      t.subscribe((e) => {
        if (e.type === "delta") emit({ type: "delta", key, delta: e.delta });
        else if (e.type === "logged") {
          const ev = e.event;
          if (ev.type === "approval/requested") {
            approvals.push({ n: nextApproval++, key, seq: ev.seq, name: ev.name, args: ev.args, reason: ev.reason });
            try {
              writeJsonFile(counterFile, { next: nextApproval });
            } catch (err) {
              notice(`审批编号没存上：${err instanceof Error ? err.message : err}`);
            }
          }
          const fresh = ev.type === "approval/requested" ? approvals.at(-1) : undefined;
          if (ev.type === "approval/answered") {
            const i = approvals.findIndex((a) => same(a.key, key) && a.seq === ev.requestSeq);
            if (i >= 0) approvals.splice(i, 1);
          }
          emit({ type: "event", key, event: ev });
          if (fresh) emit({ type: "approval", approval: fresh });
          if (ev.type === "turn/end") void log.readAll().then((all) => turnDone(key, ev, all));
        }
      });
      runners.set(`${key.persona}/${key.thread}`, t);
      return { runner: t, readAll: () => log.readAll() };
    },
  });
  function turnDone(key: ThreadKey, end: Extract<HarnessEvent, { type: "turn/end" }>, all: HarnessEvent[]) {
    const turn = turnOf(key, end, all);
    keepTurn(recent, turn);
    try {
      writeJsonFile(recentFile, recent);
    } catch {
      // 存不上只影响重启后补发
    }
    emit({ type: "turn-done", turn });
  }

  // 每个分身和主人的私聊都开起来：定时任务才会到点触发，上次没跑完的也会接着跑
  for (const p of home.personas()) await home.thread(home.ownerDm(p.id));

  return {
    personas: () => home.personas(),
    ownerDm: (p) => home.ownerDm(p),
    async newPersona(id, instructions) {
      createPersona(personasRoot, id, instructions);
      await home.thread(home.ownerDm(id));
    },
    async send(key, text, opts) {
      if (!home.personas().some((p) => p.id === key.persona)) throw new Error(`没有分身 ${key.persona}`);
      // 像密钥的文字在进日志之前处理掉：主人贴的收进仓库换成引用，别人的隐去
      return (await home.thread(key)).send(vault.inbound(key, text, opts?.source ?? "owner", opts?.external ?? false), opts);
    },
    answer(key, seq, choice) {
      const ok = runners.get(`${key.persona}/${key.thread}`)?.answer(seq, choice) ?? false;
      if (ok) remember(`${key.persona}/${key.thread}#${seq}`, choice);
      return ok;
    },
    async answerAsync(key, seq, choice) {
      const k = `${key.persona}/${key.thread}`;
      if (runners.get(k)?.answer(seq, choice)) return remember(`${k}#${seq}`, choice), { ok: true };
      const logged = (await logs.get(k)?.readAll())?.findLast((e) => e.type === "approval/answered" && e.requestSeq === seq);
      const was = decided.get(`${k}#${seq}`) ?? (logged?.type === "approval/answered" ? logged.choice : undefined);
      return { ok: false, ...(was ? { was } : {}) };
    },
    async abort(key) {
      runners.get(`${key.persona}/${key.thread}`)?.abort();
    },
    pending: () => [...approvals],
    recentTurns: () => [...recent],
    dataDir: o.data,
    vault,
    spend: async () => ({ todayUsd: await spent(), dailyUsd: o.dailyUsd ?? 5 }),
    async personaConfig(persona, set) {
      if (!home.personas().some((p) => p.id === persona)) throw new Error(`没有分身 ${persona}`);
      const c = set ? writePersonaConfig(personasRoot, persona, set) : readPersonaConfig(personasRoot, persona);
      return { ...c, todayUsd: await spent(persona) };
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    memory: !!worker,
    sandbox: !!box,
    async stop() {
      await home.settled();
      await Promise.all(memories.map((m) => m.flush()));
      if (mem && worker) {
        notice("等长期记忆把这次的对话整理完…");
        if (!(await mem.waitDrained().catch(() => false))) notice("长期记忆等了一分钟还没整理完就退出了，这一段可能没记进去");
      }
      await worker?.stop();
      await box?.stop();
      releaseLock();
    },
  };
}
export * from "./gateway.ts";
export * from "./boot.ts";
export * from "./clients.ts";
export * from "./pairing.ts";
export * from "./devices.ts";
export * from "./vault.ts";
export * from "./connectors.ts";
