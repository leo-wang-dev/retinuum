import { int, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition, ToolOutput } from "@retinuum/loop";
import type { Schedule, Scheduler } from "./scheduler.ts";

const params = obj({
  action: oneOf(["add", "list", "remove"] as const, { description: "add 新建，list 列出，remove 删除" }),
  name: opt(str({ description: "add：任务名，简短" })),
  prompt: opt(str({ description: "add：到点时要你做的事，写清楚，到时候你只看得到这句话" })),
  inMinutes: opt(int({ description: "add 一次性任务：多少分钟后触发（相对时间优先用这个，不用自己算时刻）", minimum: 1 })),
  at: opt(str({ description: "add 一次性任务：触发时刻，ISO 格式带时区，如 2026-12-16T15:00:00+08:00" })),
  everyMinutes: opt(int({ description: "add 周期任务：每隔多少分钟", minimum: 1 })),
  cron: opt(str({ description: "add 按日历的任务：cron 表达式，如 0 9 * * 1-5（工作日 9 点）" })),
  tz: opt(str({ description: "cron 用的时区，如 Asia/Shanghai；不填用机器时区" })),
  id: opt(str({ description: "remove：任务编号（从 list 看）" })),
});

const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });

function describe(s: Schedule) {
  if (s.kind === "at") return `一次，${s.at}`;
  if (s.kind === "every") return `每 ${s.everyMinutes} 分钟`;
  return `cron ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
}

/** 让分身自己管定时任务。到点的结果投回创建它的那条对话线。 */
export function routineTool(scheduler: Scheduler): ToolDefinition<Static<typeof params>> {
  return {
    tool: {
      name: "routine",
      description: "管理你自己的定时任务：到点时你会收到一条 [定时任务「名字」] 消息，按里面写的去做。时间用 inMinutes（N 分钟后）、at（某个时刻）、everyMinutes（周期）或 cron（日历）四选一。要按某个时刻建、又不确定现在几点，先 list，结果第一行是当前时间。",
      parameters: params,
    },
    idempotent: false,
    outbound: true, // 会留下以后执行的指令：网页里的话不能借它埋定时任务
    async execute(a, ctx) {
      try {
        if (a.action === "list") {
          const jobs = await scheduler.list();
          const nowLine = `现在是 ${scheduler.now().toISOString()}（本机时区 ${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
          if (jobs.length === 0) return ok(`${nowLine}\n没有定时任务。`);
          return ok([nowLine, ...jobs.map((j) => `${j.id}  ${j.name}  ${describe(j.schedule)}  下次 ${j.nextRunAt}\n  ${j.prompt}`)].join("\n"));
        }
        if (a.action === "remove") {
          if (!a.id) return fail("remove 要给 id");
          return (await scheduler.remove(a.id)) ? ok(`已删除 ${a.id}`) : fail(`没有编号为 ${a.id} 的任务`);
        }
        if (!a.name || !a.prompt) return fail("add 要给 name 和 prompt");
        const given = [a.inMinutes, a.at, a.everyMinutes, a.cron].filter((v) => v !== undefined).length;
        if (given !== 1) return fail("时间要在 inMinutes、at、everyMinutes、cron 里正好给一个");
        const schedule: Schedule =
          a.inMinutes !== undefined
            ? { kind: "at", at: new Date(scheduler.now().getTime() + a.inMinutes * 60_000).toISOString() }
            : a.at !== undefined
            ? { kind: "at", at: a.at }
            : a.everyMinutes !== undefined
              ? { kind: "every", everyMinutes: a.everyMinutes }
              : { kind: "cron", expr: a.cron!, ...(a.tz ? { tz: a.tz } : {}) };
        const job = await scheduler.add({ name: a.name, prompt: a.prompt, schedule, thread: ctx.key.thread });
        return ok(`已创建 ${job.id}「${job.name}」，${describe(job.schedule)}，下次 ${job.nextRunAt}`);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
