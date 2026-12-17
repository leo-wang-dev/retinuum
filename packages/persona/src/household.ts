import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HarnessEvent, ThreadKey } from "@retinuum/core";
import type { BudgetSource, ThreadRunner } from "@retinuum/loop";
import { loadPersonas, MAIN, type Persona } from "./profile.ts";

/** 开一条对话线时告诉调用方的信息：它据此配工具、系统提示词和预算。 */
export interface OpenInfo {
  persona: Persona;
  /** owner：分身和主人/群/访客的对话线；work：替别的分身干活的线；spawn：后台小助手。 */
  kind: "owner" | "work" | "spawn";
  /** 这条线能不能再派活（到转手上限的那一手不能）。 */
  allowDelegate: boolean;
  /** 花费记在谁头上的预算（派来的活记在发起方）。 */
  budget: BudgetSource;
}

export interface HouseholdOptions {
  /** 分身档案目录（personas/<id>/persona.md）。 */
  root: string;
  /** 派活记录放这里（delegations.json）。 */
  dataDir: string;
  /** 开一条对话线（建日志、配工具、建 ThreadRunner），由程序提供。 */
  open(key: ThreadKey, info: OpenInfo): Promise<ThreadRunner>;
  /** 急事：立刻告诉主人。 */
  onUrgent?(from: string, text: string): void;
  maxHops?: number;
  maxSpawn?: number;
  /** 没在档案里写预算的分身，每天多少美元。 */
  defaultBudgetUsd?: number;
  timezone?: string;
  /** 主人的身份 id（main 和主人私聊那条线的 trust.id）。 */
  ownerId?: string;
}

/** 一件派出去的活（派给别的分身，或后台小助手）。 */
interface Job {
  id: string;
  kind: "delegate" | "spawn";
  from: ThreadKey;
  to: string;
  /** 这件活是第几手（主人线直接派出的是 1）。 */
  hops: number;
  /** 源头可信：链条从主人线发起、且当时没沾外部内容。 */
  trusted: boolean;
  /** 花费记在谁头上：链条源头的分身。 */
  payer: string;
  status: "running" | "done";
}

export interface Household {
  personas(): Persona[];
  /** 拿到（必要时开出）一条对话线。 */
  thread(key: ThreadKey): Promise<ThreadRunner>;
  /** 派活给另一个分身，立刻返回活的编号；结果做完后作为新一轮回到 from 这条线。 */
  delegate(from: ThreadKey, req: { to: string; task: string; context?: string; tainted: boolean }): Promise<string>;
  /** 分身汇报：不急的进 main 和主人私聊的收件箱，由 main 决定说不说；急的立刻告诉主人（同时抄给 main）。 */
  report(from: ThreadKey, req: { text: string; urgent: boolean; tainted: boolean }): Promise<void>;
  /** 后台小助手：在分身内部另开一个匿名循环，结果作为新一轮回来。 */
  spawn(from: ThreadKey, req: { task: string; context?: string; tainted: boolean }): Promise<string>;
  /** 某分身今天花了多少（含记在它头上的、派出去的活）。 */
  spentToday(persona: string): number;
  /** 等所有派出去的活做完、结果送到、所有线停下（测试和退出时用）。 */
  settled(): Promise<void>;
}

const WORK = "delegate~";
const SPAWN = "spawn~";
const localDate = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);

export async function createHousehold(o: HouseholdOptions): Promise<Household> {
  const maxHops = o.maxHops ?? 3;
  const maxSpawn = o.maxSpawn ?? 3;
  const tz = o.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const jobsPath = join(o.dataDir, "delegations.json");
  const jobs = new Map<string, Job>(
    existsSync(jobsPath) ? (JSON.parse(readFileSync(jobsPath, "utf8")) as Job[]).map((j) => [j.id, j]) : [],
  );
  const save = () => {
    mkdirSync(dirname(jobsPath), { recursive: true });
    writeFileSync(`${jobsPath}.tmp`, JSON.stringify([...jobs.values()], null, 1));
    renameSync(`${jobsPath}.tmp`, jobsPath);
  };
  const threads = new Map<string, Promise<ThreadRunner>>();
  const pendingSends = new Set<Promise<unknown>>();
  /** 今天的花费账：分身 → 美元。按每条线落盘的 budget/charged 记，派来的活记在发起方。 */
  const ledger = new Map<string, number>();
  const today = () => localDate(new Date(), tz);

  const persona = (id: string) => loadPersonas(o.root).find((p) => p.id === id);
  const jobOf = (key: ThreadKey) => {
    const id = key.thread.startsWith(WORK) ? key.thread.slice(WORK.length) : key.thread.startsWith(SPAWN) ? key.thread.slice(SPAWN.length) : undefined;
    return id ? jobs.get(id) : undefined;
  };
  const payerOf = (key: ThreadKey) => jobOf(key)?.payer ?? key.persona;
  const track = <T>(p: Promise<T>) => {
    pendingSends.add(p);
    void p.finally(() => pendingSends.delete(p)).catch(() => {});
    return p;
  };

  const charge = (key: ThreadKey, e: HarnessEvent) => {
    if (e.type !== "budget/charged" || localDate(new Date(e.ts), tz) !== today()) return;
    const who = payerOf(key);
    ledger.set(who, (ledger.get(who) ?? 0) + e.usd);
  };

  function thread(key: ThreadKey): Promise<ThreadRunner> {
    const k = `${key.persona}/${key.thread}`;
    const had = threads.get(k);
    if (had) return had;
    const p = (async () => {
      const ps = persona(key.persona);
      if (!ps) throw new Error(`没有分身 ${key.persona}`);
      const job = jobOf(key);
      const payer = payerOf(key);
      const kind: OpenInfo["kind"] = job ? (job.kind === "spawn" ? "spawn" : "work") : "owner";
      const budgetOf = persona(payer)?.budgetUsd ?? o.defaultBudgetUsd ?? 5;
      const t = await o.open(key, {
        persona: ps,
        kind,
        allowDelegate: kind === "owner" || (kind === "work" && job!.hops < maxHops),
        budget: { dailyUsd: budgetOf, timezone: tz, spentToday: () => ledger.get(payer) ?? 0 },
      });
      let turn: HarnessEvent[] = [];
      t.subscribe((te) => {
        if (te.type !== "logged") return;
        charge(key, te.event);
        if (!job) return;
        turn.push(te.event);
        if (te.event.type === "turn/end") {
          const events = turn;
          turn = [];
          void track(finish(job, events, te.event.stop));
        }
      });
      return t;
    })();
    threads.set(k, p);
    p.catch(() => threads.delete(k));
    return p;
  }

  /** 干活线的一轮结束：最后的回复作为结果送回发起方那条线（一问一答，按编号只送一次）。 */
  async function finish(job: Job, events: HarnessEvent[], stop: string) {
    if (job.status === "done") return;
    const reply = events
      .filter((e): e is Extract<HarnessEvent, { type: "llm/response" }> => e.type === "llm/response")
      .map((e) => e.message.content.map((c) => (c.type === "text" ? c.text : "")).join(""))
      .filter((t) => t.trim())
      .at(-1);
    const usd = events.reduce((s, e) => s + (e.type === "budget/charged" ? e.usd : 0), 0);
    const ps = persona(job.to);
    const who = job.kind === "spawn" ? "后台小助手" : `分身 ${job.to}（${ps?.name ?? job.to}）`;
    const text = [
      `${who}交回了第 ${job.id} 件活的结果${stop === "done" ? "" : `（没做完：${stop}）`}：`,
      reply ?? "（没有回复）",
      `—— 花费 $${usd.toFixed(2)}`,
    ].join("\n");
    job.status = "done";
    save();
    const from = await thread(job.from);
    await from.send(text, { source: "delegate", mode: "followUp", external: !job.trusted, msgId: `job:${job.id}:result` });
  }

  function start(job: Job, text: string) {
    jobs.set(job.id, job);
    save();
    void track(thread(workKey(job)).then((t) => t.send(text, { source: "delegate", external: !job.trusted, msgId: `job:${job.id}:task` })));
  }

  /** 干活线的身份。源头可信的派活：替主人跑腿，沿用源头的主人身份（能用对方自己的记忆）；其余按分身间对话（外部）。新建和重启都用它。 */
  function workKey(job: Job): ThreadKey {
    const owner = job.trusted && job.kind === "delegate" && job.from.trust.kind === "owner";
    return { persona: job.to, thread: `${job.kind === "spawn" ? SPAWN : WORK}${job.id}`, trust: owner ? job.from.trust : { kind: "persona", id: job.from.persona } };
  }

  const brief = (head: string, task: string, context?: string) =>
    [head, `任务：${task}`, ...(context?.trim() ? [`背景：${context.trim()}`] : []), "做完直接回复结果（你的回复会原样交回去）；不要反问，缺信息就说明缺什么。"].join("\n");

  // 重启：没做完的活重新开出它的干活线（会自己续跑），等它结束后照常交回。
  // 放到下一拍：open 里常要用到 createHousehold 的返回值（建工具），这时调用方还没拿到它
  setImmediate(() => {
    for (const j of jobs.values()) if (j.status === "running") void thread(workKey(j));
  });

  return {
    personas: () => loadPersonas(o.root),
    thread,
    async delegate(from, { to, task, context, tainted }) {
      const target = persona(to);
      if (!target) throw new Error(`没有分身 ${to}。现有：${loadPersonas(o.root).map((p) => p.id).join(", ")}`);
      if (to === from.persona) throw new Error("不能派活给自己；要后台做用 spawn。");
      const parent = jobOf(from);
      const hops = (parent?.hops ?? 0) + 1;
      if (hops > maxHops) {
        const msg = `分身 ${from.persona} 想把活再派给 ${to}，但这件活已经转了 ${maxHops} 手，停下了。任务：${task}`;
        o.onUrgent?.(from.persona, msg);
        throw new Error(`这件活已经转了 ${maxHops} 手，不能再派；已经报告主人。请自己做完或说明卡在哪里。`);
      }
      const trusted = (parent ? parent.trusted : from.trust.kind === "owner") && !tainted;
      const id = randomBytes(4).toString("hex");
      const fromPs = persona(from.persona);
      start({ id, kind: "delegate", from, to, hops, trusted, payer: parent?.payer ?? from.persona, status: "running" }, brief(`来自分身 ${from.persona}（${fromPs?.name ?? from.persona}）的委托（不是主人直接说的）。`, task, context));
      return id;
    },
    async report(from, { text, urgent, tainted }) {
      const ps = persona(from.persona);
      const line = `分身 ${from.persona}（${ps?.name ?? from.persona}）汇报${urgent ? "【急，已直接告诉主人】" : ""}：${text}`;
      if (urgent) o.onUrgent?.(from.persona, text);
      const trusted = (jobOf(from)?.trusted ?? from.trust.kind === "owner") && !tainted;
      const main = await thread({ persona: MAIN, thread: "owner-dm", trust: { kind: "owner", id: o.ownerId ?? "owner" } });
      await track(main.send(line, { source: "persona", mode: "followUp", external: !trusted }));
    },
    async spawn(from, { task, context, tainted }) {
      const running = [...jobs.values()].filter((j) => j.kind === "spawn" && j.status === "running" && j.to === from.persona).length;
      if (running >= maxSpawn) throw new Error(`后台小助手已经有 ${running} 个在跑（上限 ${maxSpawn}），等它们交回再派。`);
      const parent = jobOf(from);
      const trusted = (parent ? parent.trusted : from.trust.kind === "owner") && !tainted;
      const id = randomBytes(4).toString("hex");
      start({ id, kind: "spawn", from, to: from.persona, hops: parent?.hops ?? 0, trusted, payer: parent?.payer ?? from.persona, status: "running" }, brief("你是后台小助手，只管做完下面这件事。", task, context));
      return id;
    },
    spentToday: (p) => ledger.get(p) ?? 0,
    async settled() {
      for (let i = 0; i < 100; i++) {
        await Promise.all([...pendingSends]);
        await Promise.all([...threads.values()].map(async (t) => (await t).whenIdle()));
        if (pendingSends.size === 0 && ![...jobs.values()].some((j) => j.status === "running")) {
          await Promise.all([...threads.values()].map(async (t) => (await t).whenIdle()));
          if (pendingSends.size === 0) return;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("settled: 等了很久还没停下");
    },
  };
}
