import type { HarnessEvent } from "@retinuum/core";
import { defaultCompaction, type CompactionLimits } from "./compact.ts";

export interface Limits {
  /** 每轮最多几步（一步 = 一次模型调用 + 它的工具）。前台默认不限；后台运行由 inbox 块传入上限。 */
  maxSteps: number;
  /** 同一调用连续出现到这个次数，提醒一次。 */
  repeatWarn: number;
  /** 同一调用连续出现到这个次数，不执行并停下。 */
  repeatStop: number;
  /** 上下文压缩（设计文档 5.2.1）。 */
  compaction: CompactionLimits;
}

export const defaultLimits: Limits = { maxSteps: Infinity, repeatWarn: 3, repeatStop: 20, compaction: defaultCompaction };

export interface BudgetSource {
  dailyUsd: number;
  /** 主人时区，按它的零点重置。 */
  timezone: string;
  /** 外部账本算好的今日已花（例如整个分身，含它派出去的活）；不填就按这条线自己的日志算。 */
  spentToday?: () => number | Promise<number>;
}

const localDate = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);

/** now 所在的"本地自然日"里已花的钱。 */
export function spentToday(events: HarnessEvent[], tz: string, now: Date): number {
  const today = localDate(now, tz);
  let usd = 0;
  for (const e of events) if (e.type === "budget/charged" && localDate(new Date(e.ts), tz) === today) usd += e.usd;
  return usd;
}

/** 参数按键排序后序列化，{a,b} 与 {b,a} 视为相同。 */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** 从日志末尾往前数，和 (name,args) 相同的连续 tool/call 有几次；中间夹了不同调用就停。 */
export function repeatCount(events: HarnessEvent[], name: string, args: unknown): number {
  const sig = stable(args);
  let n = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "tool/call") continue;
    if (e.name !== name || stable(e.args) !== sig) break;
    n++;
  }
  return n;
}
