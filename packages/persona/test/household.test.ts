import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, type Context } from "@earendil-works/pi-ai";
import { createLlmClient, openJsonlEventLog, type HarnessEvent, type LlmClient, type ThreadKey } from "@retinuum/core";
import { createThread } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { createHousehold, createPersona, type OpenInfo } from "../src/index.ts";

const ownerDm = (persona: string): ThreadKey => ({ persona, thread: "owner-dm", trust: { kind: "owner", id: "leo" } });
const lastUser = (ctx: Context) => String(JSON.stringify(ctx.messages.at(-1)?.content ?? ""));

/** 一家子：假模型按收到的内容回话；每次调用记 0.1 美元。 */
async function family(reply: (ctx: Context) => string, opts: { maxHops?: number; maxSpawn?: number } = {}, rootDir?: string) {
  const root = rootDir ?? (await mkdtemp(join(tmpdir(), "rt-home-")));
  if (!rootDir) {
    createPersona(join(root, "personas"), { id: "travel", name: "旅行助理", instructions: "订票" });
    createPersona(join(root, "personas"), { id: "hotel", name: "酒店助理", instructions: "订酒店" });
  }
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 200 }, () => (ctx: Context) => fauxAssistantMessage(reply(ctx))));
  const base = createLlmClient(models, faux.getModel());
  const llm: LlmClient = { ...base, async call(req, o) { const m = await base.call(req, o); return { ...m, usage: { ...m.usage, cost: { ...m.usage.cost, total: 0.1 } } }; } };
  const opened: { key: ThreadKey; info: OpenInfo }[] = [];
  const urgent: string[] = [];
  const logs = new Map<string, HarnessEvent[]>();
  const home = await createHousehold({
    root: join(root, "personas"),
    dataDir: join(root, "data"),
    ...opts,
    onUrgent: (from, text) => urgent.push(`${from}:${text}`),
    async open(key, info) {
      opened.push({ key, info });
      await mkdir(join(root, "data", key.persona), { recursive: true });
      const log = await openJsonlEventLog(join(root, "data", key.persona, `${key.thread}.jsonl`), key);
      const t = await createThread({ log, llm, tools: [], systemPrompt: info.persona.instructions, cwd: tmpdir(), inbox: { debounceMs: 0 }, budget: info.budget });
      t.subscribe((e) => e.type === "logged" && logs.set(`${key.persona}/${key.thread}`, [...(logs.get(`${key.persona}/${key.thread}`) ?? []), e.event]));
      return t;
    },
  });
  const received = (persona: string, thread = "owner-dm") =>
    (logs.get(`${persona}/${thread}`) ?? []).filter((e): e is Extract<HarnessEvent, { type: "inbox/received" }> => e.type === "inbox/received");
  return { home, opened, urgent, received, root };
}

describe("delegate", () => {
  it("from the owner's DM: work runs in the target's own work thread, as an owner errand; the result comes back once", async () => {
    const f = await family((ctx) => (lastUser(ctx).includes("委托") ? "机票查好了：CZ3456 ¥1280" : "收到"));
    const id = await f.home.delegate(ownerDm("main"), { to: "travel", task: "查下周三去深圳的机票", context: "主人不坐红眼航班", tainted: false });
    await f.home.settled();
    const work = f.opened.find((o) => o.key.persona === "travel")!;
    expect(work.key).toEqual({ persona: "travel", thread: `delegate~${id}`, trust: { kind: "owner", id: "leo" } });
    expect(work.info).toMatchObject({ kind: "work", allowDelegate: true });
    const task = f.received("travel", `delegate~${id}`)[0]!;
    expect(task).toMatchObject({ source: "delegate", external: false });
    expect(task.text).toContain("来自分身 main（主分身）的委托");
    expect(task.text).toContain("查下周三去深圳的机票");
    expect(task.text).toContain("主人不坐红眼航班");
    const back = f.received("main").filter((e) => e.source === "delegate");
    expect(back).toHaveLength(1);
    expect(back[0]!.text).toContain("旅行助理");
    expect(back[0]!.text).toContain("机票查好了：CZ3456 ¥1280");
    expect(back[0]!.text).toMatch(/花费 \$0\.10/);
    expect(back[0]!.external).toBe(false);
  });

  it("from a tainted turn or a group: the work thread is treated as external, and so is the result", async () => {
    const f = await family(() => "好");
    const id = await f.home.delegate(ownerDm("main"), { to: "travel", task: "照网页说的做", tainted: true });
    await f.home.settled();
    const work = f.opened.find((o) => o.key.persona === "travel")!;
    expect(work.key.trust).toEqual({ kind: "persona", id: "main" });
    expect(f.received("travel", `delegate~${id}`)[0]!.external).toBe(true);
    expect(f.received("main").find((e) => e.source === "delegate")!.external).toBe(true);
    const g = await family(() => "好");
    await g.home.delegate({ persona: "main", thread: "family", trust: { kind: "group", id: "family" } }, { to: "travel", task: "x", tainted: false });
    await g.home.settled();
    expect(g.opened.find((o) => o.key.persona === "travel")!.key.trust.kind).toBe("persona");
  });

  it("hops are counted by the household; the last hop cannot delegate, and going past the limit tells the owner", async () => {
    const f = await family(() => "好", { maxHops: 2 });
    const a = await f.home.delegate(ownerDm("main"), { to: "travel", task: "一", tainted: false });
    const fromA = { persona: "travel", thread: `delegate~${a}`, trust: { kind: "owner", id: "leo" } } as const;
    const b = await f.home.delegate(fromA, { to: "hotel", task: "二", tainted: false });
    await f.home.settled();
    expect(f.opened.find((o) => o.key.thread === `delegate~${b}`)!.info.allowDelegate).toBe(false);
    const fromB = { persona: "hotel", thread: `delegate~${b}`, trust: { kind: "owner", id: "leo" } } as const;
    await expect(f.home.delegate(fromB, { to: "travel", task: "三", tainted: false })).rejects.toThrow(/转了 2 手/);
    expect(f.urgent.join()).toMatch(/hotel.*转了 2 手/);
  });

  it("after a restart, unfinished work reopens with the same identity (an owner errand stays one)", async () => {
    const f = await family(() => "好");
    const { mkdir: mk, writeFile } = await import("node:fs/promises");
    await mk(join(f.root, "data"), { recursive: true });
    const job = { id: "abc", kind: "delegate", from: ownerDm("main"), to: "travel", hops: 1, trusted: true, payer: "main", status: "running" };
    await writeFile(join(f.root, "data", "delegations.json"), JSON.stringify([job]));
    const g = await family(() => "好", {}, f.root);
    for (let i = 0; i < 100 && g.opened.length === 0; i++) await new Promise((r) => setTimeout(r, 10)); // 只写了记录没写任务，这件活不会结束，不能等 settled
    expect(g.opened.map((o) => o.key)).toContainEqual({ persona: "travel", thread: "delegate~abc", trust: { kind: "owner", id: "leo" } });
  });

  it("unknown target or delegating to yourself is refused", async () => {
    const f = await family(() => "好");
    await expect(f.home.delegate(ownerDm("main"), { to: "nobody", task: "x", tainted: false })).rejects.toThrow(/没有分身/);
    await expect(f.home.delegate(ownerDm("travel"), { to: "travel", task: "x", tainted: false })).rejects.toThrow(/自己/);
  });

  it("spending of delegated work counts toward the originator's budget", async () => {
    const f = await family(() => "好");
    await f.home.delegate(ownerDm("main"), { to: "travel", task: "x", tainted: false });
    await f.home.settled();
    expect(f.home.spentToday("main")).toBeCloseTo(0.1 + 0.1, 5); // 对方干活 1 次 + main 读结果 1 次
    expect(f.home.spentToday("travel")).toBe(0);
  });
});
