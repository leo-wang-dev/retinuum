import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { Cron } from "croner";

export type Schedule =
  | { kind: "at"; at: string } // 某个时刻一次（ISO，带时区）
  | { kind: "every"; everyMinutes: number } // 每隔 N 分钟，从创建时起算
  | { kind: "cron"; expr: string; tz?: string }; // cron 表达式，时区缺省用机器的

export interface Job {
  id: string;
  name: string;
  prompt: string;
  schedule: Schedule;
  /** 到点投进哪条对话线（"哪来回哪"：默认是创建它的那条线）。 */
  thread: string;
  createdAt: string;
  /** 下一次计划触发的时间。 */
  nextRunAt: string;
  lastRunAt?: string;
}

/** 到点投递的一件：msgId = job:<id>:<计划时间>，同一次触发重复投递时收件箱会丢掉。 */
export type Delivery = { thread: string; text: string; msgId: string };

export interface SchedulerOptions {
  /** 任务存哪（每个分身一份 jobs.json）。 */
  path: string;
  /** 投进收件箱；返回 false 表示重复投递被丢掉（照样算已触发）。 */
  deliver: (d: Delivery) => Promise<boolean>;
  now?: () => Date;
}

export interface Scheduler {
  add(input: { name: string; prompt: string; schedule: Schedule; thread: string }): Promise<Job>;
  remove(id: string): Promise<boolean>;
  list(): Promise<Job[]>;
  /** 把已经到点的任务各触发一次（停机错过的也只补一次）。 */
  tick(): Promise<void>;
  /** 调度器用的时钟（测试里可控）。 */
  now(): Date;
  /** 开始按时 tick；返回停止函数。 */
  start(): () => void;
}

/** 停机后补跑时，推迟超过这么久才在文字里说明。 */
const LATE_MS = 60_000;
/** 两次检查之间最长隔多久（机器睡眠、改系统时间后也能尽快对上）。 */
const MAX_SLEEP_MS = 60_000;

const iso = (d: Date) => d.toISOString();
const fmt = (d: Date) => d.toLocaleString("zh-CN", { hour12: false });

/** schedule 在 after 之后的下一次触发；没有了（一次性的已过）返回 undefined。 */
export function nextAfter(s: Schedule, after: Date, anchor: Date): Date | undefined {
  switch (s.kind) {
    case "at": {
      const t = new Date(s.at);
      return t > after ? t : undefined;
    }
    case "every": {
      const step = s.everyMinutes * 60_000;
      const k = Math.floor((after.getTime() - anchor.getTime()) / step) + 1;
      return new Date(anchor.getTime() + Math.max(k, 1) * step);
    }
    case "cron":
      return new Cron(s.expr, { timezone: s.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone, paused: true }).nextRun(after) ?? undefined;
  }
}

function validate(s: Schedule, now: Date) {
  if (s.kind === "at") {
    const t = new Date(s.at);
    if (Number.isNaN(t.getTime()) || !/T.*(Z|[+-]\d{2}:?\d{2})$/i.test(s.at))
      throw new Error(`时间要是 ISO 格式、带时区：${s.at}（例如 2026-12-16T15:00:00+08:00）`);
    if (t <= now) throw new Error(`时间已经过去了：${s.at}`);
  } else if (s.kind === "every") {
    if (!Number.isInteger(s.everyMinutes) || s.everyMinutes < 1) throw new Error("everyMinutes 要是不小于 1 的整数");
  } else {
    // 只收 5 段（分 时 日 月 周）：6 段带秒，一不小心就是每秒调一次模型
    if (s.expr.trim().split(/\s+/).length !== 5) throw new Error(`cron 只支持 5 段（分 时 日 月 周），不支持秒级：${s.expr}`);
    new Cron(s.expr, { timezone: s.tz, paused: true }); // 表达式或时区不对会抛错
  }
}

export async function createScheduler(opts: SchedulerOptions): Promise<Scheduler> {
  const now = opts.now ?? (() => new Date());
  let jobs: Job[] = await load(opts.path);
  let stopRunning: (() => void) | undefined;
  let rearm: (() => void) | undefined; // 新加的任务可能比循环正在睡的那一觉早到点：叫醒它重新算
  // 所有改动排成一队，tick 和工具调用不会互相覆盖
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  const save = async () => {
    const tmp = `${opts.path}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, jobs }, null, 2));
    await rename(tmp, opts.path); // 改名是原子的：文件要么是旧的要么是新的
  };

  async function fire(job: Job, t: Date) {
    const due = new Date(job.nextRunAt);
    const late = t.getTime() - due.getTime();
    const note = late > LATE_MS ? `\n（本应在 ${fmt(due)} 触发，助理当时没在运行，推迟了约 ${Math.round(late / 60_000)} 分钟。）` : "";
    // 先投递再保存：投递落盘后进程被杀，重启会再投一次，同一个 msgId 被收件箱丢掉
    await opts.deliver({ thread: job.thread, text: `[定时任务「${job.name}」] ${job.prompt}${note}`, msgId: `job:${job.id}:${iso(due)}` });
    job.lastRunAt = iso(due);
    const next = nextAfter(job.schedule, t, new Date(job.createdAt));
    if (next) job.nextRunAt = iso(next);
    else jobs = jobs.filter((j) => j !== job);
  }

  const scheduler: Scheduler = {
    add: (input) =>
      serial(async () => {
        const t = now();
        validate(input.schedule, t);
        const next = nextAfter(input.schedule, t, t);
        if (!next) throw new Error("这个时间表以后不会再触发");
        const job: Job = { id: randomUUID().slice(0, 8), ...input, createdAt: iso(t), nextRunAt: iso(next) };
        jobs.push(job);
        await save();
        rearm?.();
        return job;
      }),
    remove: (id) =>
      serial(async () => {
        const before = jobs.length;
        jobs = jobs.filter((j) => j.id !== id);
        if (jobs.length === before) return false;
        await save();
        return true;
      }),
    list: async () => structuredClone(jobs),
    now,
    tick: () =>
      serial(async () => {
        const t = now();
        const due = jobs.filter((j) => new Date(j.nextRunAt) <= t);
        // 一个任务投递失败不挡住其他任务；失败的下次 tick 再试
        let firstError: unknown;
        for (const job of due) {
          try {
            await fire(job, t);
            await save();
          } catch (err) {
            firstError ??= err;
          }
        }
        if (firstError !== undefined) throw firstError;
      }),
    start() {
      if (stopRunning) return stopRunning; // 只开一个循环
      let timer: NodeJS.Timeout | undefined;
      let stopped = false;
      const loop = async () => {
        try {
          await scheduler.tick();
        } catch (err) {
          console.error("[schedule] tick failed:", err);
        }
        if (stopped) return;
        // 手改坏的 nextRunAt 是 NaN，跳过，不然 setTimeout(NaN) 会空转
        const soonest = Math.min(...jobs.map((j) => new Date(j.nextRunAt).getTime()).filter((n) => !Number.isNaN(n)), Infinity);
        clearTimeout(timer); // 叫醒时可能有两圈在跑：后算完的那圈作数，只留一个定时器
        timer = setTimeout(loop, Math.max(0, Math.min(soonest - now().getTime(), MAX_SLEEP_MS)));
      };
      void loop();
      rearm = () => {
        if (stopped) return;
        clearTimeout(timer);
        timer = setTimeout(loop, 0);
      };
      stopRunning = () => {
        stopped = true;
        clearTimeout(timer);
        stopRunning = undefined;
        rearm = undefined;
      };
      return stopRunning;
    },
  };
  return scheduler;
}

async function load(path: string): Promise<Job[]> {
  try {
    return (JSON.parse(await readFile(path, "utf8")) as { jobs: Job[] }).jobs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}
