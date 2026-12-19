import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { createScheduler, routineTool, type Delivery } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const jobsPath = async () => join(await mkdtemp(join(tmpdir(), "rt-sched-")), "jobs.json");

/** 可控时钟 + 记下每次投递。 */
function rig(path: string, start: string) {
  let now = new Date(start);
  const sent: Delivery[] = [];
  const open = (deliver: (d: Delivery) => Promise<boolean> = async (d) => (sent.push(d), true)) =>
    createScheduler({ path, deliver, now: () => now });
  return { sent, open, at: (iso: string) => (now = new Date(iso)) };
}

describe("scheduler", () => {
  it("a job added while the loop sleeps (no jobs yet → up to a minute) wakes it: it fires on time, not a minute late", async () => {
    const sent: Delivery[] = [];
    const s = await createScheduler({ path: await jobsPath(), deliver: async (d) => (sent.push(d), true) });
    const stop = s.start();
    await new Promise((r) => setTimeout(r, 50));
    await s.add({ name: "马上", prompt: "x", schedule: { kind: "at", at: new Date(Date.now() + 300).toISOString() }, thread: "owner-dm" });
    const end = Date.now() + 3000;
    while (!sent.length && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    stop();
    expect(sent).toHaveLength(1);
  });

  it("an 'at' job fires once when due and is then removed", async () => {
    const r = rig(await jobsPath(), "2026-12-16T01:00:00Z");
    const s = await r.open();
    const job = await s.add({ name: "开会提醒", prompt: "提醒主人三点开会", schedule: { kind: "at", at: "2026-12-16T07:00:00Z" }, thread: "owner-dm" });
    await s.tick();
    expect(r.sent).toHaveLength(0);
    r.at("2026-12-16T07:00:05Z");
    await s.tick();
    await s.tick();
    expect(r.sent).toEqual([
      { thread: "owner-dm", text: "[定时任务「开会提醒」] 提醒主人三点开会", msgId: `job:${job.id}:2026-12-16T07:00:00.000Z` },
    ]);
    expect(await s.list()).toEqual([]);
  });

  it("missed runs while down fire once, saying how late, then resume the normal cadence", async () => {
    const path = await jobsPath();
    const r = rig(path, "2026-12-16T00:00:00Z");
    const s = await r.open();
    await s.add({ name: "看邮箱", prompt: "看看有没有新邮件", schedule: { kind: "every", everyMinutes: 30 }, thread: "owner-dm" });
    // 停机 3 小时：错过 6 次
    r.at("2026-12-16T03:10:00Z");
    const s2 = await r.open();
    await s2.tick();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain("本应在");
    expect(r.sent[0]!.text).toContain("推迟了约 160 分钟");
    expect(r.sent[0]!.msgId).toMatch(/:2026-12-16T00:30:00.000Z$/);
    const [job] = await s2.list();
    expect(job!.nextRunAt).toBe("2026-12-16T03:30:00.000Z");
    r.at("2026-12-16T03:30:01Z");
    await s2.tick();
    expect(r.sent).toHaveLength(2);
    expect(r.sent[1]!.text).not.toContain("本应在");
  });

  it("cron expressions use the job's timezone", async () => {
    const r = rig(await jobsPath(), "2026-12-16T00:30:00Z"); // 北京时间 08:30
    const s = await r.open();
    const job = await s.add({ name: "早报", prompt: "整理今天的日程", schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" }, thread: "owner-dm" });
    expect(job.nextRunAt).toBe("2026-12-16T01:00:00.000Z");
  });

  it("rejects bad schedules", async () => {
    const r = rig(await jobsPath(), "2026-12-16T00:00:00Z");
    const s = await r.open();
    await expect(s.add({ name: "x", prompt: "y", schedule: { kind: "cron", expr: "not a cron" }, thread: "t" })).rejects.toThrow();
    await expect(s.add({ name: "x", prompt: "y", schedule: { kind: "at", at: "2026-12-15T00:00:00Z" }, thread: "t" })).rejects.toThrow(/过去/);
    await expect(s.add({ name: "x", prompt: "y", schedule: { kind: "every", everyMinutes: 0 }, thread: "t" })).rejects.toThrow();
  });

  it("a crash between delivering and saving re-delivers with the same msgId", async () => {
    const path = await jobsPath();
    const r = rig(path, "2026-12-16T00:00:00Z");
    const s = await r.open();
    await s.add({ name: "a", prompt: "b", schedule: { kind: "every", everyMinutes: 10 }, thread: "t" });
    r.at("2026-12-16T00:10:00Z");
    const crashing = await r.open(async (d) => {
      r.sent.push(d);
      throw new Error("进程在这里被杀");
    });
    await expect(crashing.tick()).rejects.toThrow();
    const again = await r.open();
    await again.tick();
    expect(r.sent.map((d) => d.msgId)).toEqual([r.sent[0]!.msgId, r.sent[0]!.msgId]);
  });

  it("routine tool adds, lists and removes jobs for the calling thread", async () => {
    const r = rig(await jobsPath(), "2026-12-16T00:00:00Z");
    const s = await r.open();
    const tool = routineTool(s);
    const ctx = { cwd: "/", signal: new AbortController().signal, key };
    const text = async (args: Parameters<typeof tool.execute>[0]) => {
      const out = await tool.execute(args, ctx);
      return { text: out.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: !!out.isError };
    };
    const added = await text({ action: "add", name: "喝水", prompt: "提醒主人喝水", everyMinutes: 60 });
    expect(added.isError).toBe(false);
    const [job] = await s.list();
    expect(job).toMatchObject({ name: "喝水", thread: "owner-dm", schedule: { kind: "every", everyMinutes: 60 } });
    const listed = (await text({ action: "list" })).text;
    expect(listed).toContain("喝水");
    expect(listed).toContain("现在是 2026-12-16T00:00:00.000Z"); // 模型不知道现在几点，靠它算绝对时刻
    expect((await text({ action: "add", name: "x", prompt: "y", cron: "bad" })).isError).toBe(true);
    expect((await text({ action: "add", name: "x", prompt: "y" })).isError).toBe(true); // 没给时间
    const rel = await text({ action: "add", name: "取快递", prompt: "提醒主人取快递", inMinutes: 10 });
    expect(rel.text).toContain("2026-12-16T00:10:00.000Z");
    expect((await text({ action: "add", name: "x", prompt: "y", inMinutes: 5, everyMinutes: 5 })).isError).toBe(true);
    expect((await text({ action: "remove", id: job!.id })).isError).toBe(false);
    await s.remove((await s.list()).find((j) => j.name === "取快递")!.id);
    expect(await s.list()).toEqual([]);
  });

  it("rejects per-second cron and times without a timezone", async () => {
    const r = rig(await jobsPath(), "2026-12-16T00:00:00Z");
    const s = await r.open();
    await expect(s.add({ name: "x", prompt: "y", schedule: { kind: "cron", expr: "* * * * * *" }, thread: "t" })).rejects.toThrow(/秒/);
    await expect(s.add({ name: "x", prompt: "y", schedule: { kind: "at", at: "2026-12-17T15:00" }, thread: "t" })).rejects.toThrow(/时区/);
    await expect(s.add({ name: "x", prompt: "y", schedule: { kind: "at", at: "2026-12-17" }, thread: "t" })).rejects.toThrow(/时区/);
    await s.add({ name: "ok", prompt: "y", schedule: { kind: "at", at: "2026-12-17T15:00:00+08:00" }, thread: "t" });
  });

  it("one job whose delivery keeps failing does not block the others", async () => {
    const r = rig(await jobsPath(), "2026-12-16T00:00:00Z");
    const s = await r.open();
    await s.add({ name: "坏的", prompt: "a", schedule: { kind: "every", everyMinutes: 10 }, thread: "broken" });
    await s.add({ name: "好的", prompt: "b", schedule: { kind: "every", everyMinutes: 10 }, thread: "ok" });
    r.at("2026-12-16T00:10:00Z");
    const s2 = await r.open(async (d) => {
      if (d.thread === "broken") throw new Error("那条线坏了");
      r.sent.push(d);
      return true;
    });
    await expect(s2.tick()).rejects.toThrow("那条线坏了");
    expect(r.sent.map((d) => d.thread)).toEqual(["ok"]);
  });
});
