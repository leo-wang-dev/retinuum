import type { HarnessEvent, ThreadKey } from "@retinuum/core";
import type { ThreadRunner } from "@retinuum/loop";
import { hasLimits } from "./config.ts";
import { loadPersonas, type Persona } from "./profile.ts";

export interface HouseholdOptions {
  /** 分身目录（personas/<id>/AGENT.md）。 */
  root: string;
  /** 开一条对话线（建日志、配工具、建 ThreadRunner），由程序提供；readAll 读这条线的日志（刹车和花费都从日志算，重启也接得上）。 */
  open(key: ThreadKey, persona: Persona): Promise<{ runner: ThreadRunner; readAll(): Promise<HarnessEvent[]> }>;
  /** 主人的身份 id（每个分身和主人私聊那条线的 trust.id）。 */
  ownerId?: string;
  /** 分身之间连续多少条消息（中间主人没说话）就停下，缺省 20（同 Grok Bot）。 */
  maxBotMessages?: number;
  /** 到了上限：告诉主人。 */
  onLimit?(text: string): void;
  /** 按哪个时区算"今天"的花费。 */
  timezone?: string;
}

export interface Household {
  personas(): Persona[];
  /** 拿到（必要时开出）一条对话线。 */
  thread(key: ThreadKey): Promise<ThreadRunner>;
  /** 某分身和主人的私聊：它唯一的收件箱，别的分身的消息也投在这里。 */
  ownerDm(persona: string): ThreadKey;
  /**
   * 给分身发一条消息（不等回复）。tainted：发送这一轮沾过外部内容，标记跟着消息走。
   * msgId：去重键（工具调用编号）；对方收件箱按它去重，续跑重发也只投一次。
   */
  send(from: ThreadKey, to: string, text: string, tainted: boolean, msgId?: string): Promise<void>;
  /** 一家子今天合起来花了多少（预算按整个一家子算：新建分身不会多出一份额度）。 */
  spentToday(): Promise<number>;
  /** 等所有线停下（测试和退出时用）。 */
  settled(): Promise<void>;
}

const localDate = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);

/**
 * 一家子分身。框架只管模型管不了的事：消息送到、外部内容的标记跟着走、分身之间互发不停时刹车、合起来的花费。
 * 谁跟谁说、说什么、要不要转告主人，都是模型自己的事。
 */
export function createHousehold(o: HouseholdOptions): Household {
  const max = o.maxBotMessages ?? 20;
  const tz = o.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const threads = new Map<string, Promise<ThreadRunner>>();
  const readers = new Map<string, () => Promise<HarnessEvent[]>>();
  const pending = new Set<Promise<unknown>>();
  let sent = 0; // 一共发过几条（settled 据此判断等的这一遍里有没有新消息）
  let warnedFor: string | undefined; // 对哪一次主人说话之后的上限提醒过了（只提醒一次）
  const ownerDm = (persona: string): ThreadKey => ({ persona, thread: "owner-dm", trust: { kind: "owner", id: o.ownerId ?? "owner" } });
  const allEvents = async () => (await Promise.all([...readers.values()].map((r) => r()))).flat();

  function thread(key: ThreadKey): Promise<ThreadRunner> {
    const k = `${key.persona}/${key.thread}`;
    const had = threads.get(k);
    if (had) return had;
    const p = (async () => {
      const ps = loadPersonas(o.root).find((x) => x.id === key.persona);
      if (!ps) throw new Error(`没有分身 ${key.persona}`);
      const { runner, readAll } = await o.open(key, ps);
      readers.set(k, readAll);
      return runner;
    })();
    threads.set(k, p);
    p.catch(() => threads.delete(k));
    return p;
  }

  return {
    personas: () => loadPersonas(o.root),
    thread,
    ownerDm,
    async send(from, to, text, tainted, msgId) {
      if (to === from.persona) throw new Error("不能发给自己。");
      if (!loadPersonas(o.root).some((p) => p.id === to)) throw new Error(`没有分身 ${to}。现有：${loadPersonas(o.root).map((p) => p.id).join(", ")}`);
      const t = await thread(ownerDm(to));
      // 刹车从日志算：主人最后一次说话（落进收件箱那一刻）之后，分身之间投了几条
      const queued = (await allEvents()).filter((e): e is Extract<HarnessEvent, { type: "inbox/queued" }> => e.type === "inbox/queued");
      const lastOwner = queued.filter((e) => e.source === "owner").reduce((m, e) => (e.ts > m ? e.ts : m), "");
      const since = queued.filter((e) => e.source === "persona" && e.ts > lastOwner);
      if (since.length >= max) {
        if (warnedFor !== lastOwner) o.onLimit?.(`分身之间已经连续发了 ${max} 条消息，停下了，等你说话再继续（最后一条：${from.persona} → ${to}）。`);
        warnedFor = lastOwner;
        throw new Error(`分身之间已经连续发了 ${max} 条消息，先停下，已经告诉主人；等主人说话再继续。`);
      }
      // 群线、访客线里发出的消息，内容受外人影响；和本轮沾染一样按外部内容对待。
      // 主人给发信的分身定了限制（工具清单、预算）的也是：不然它托别的分身办事就绕过了限制（第 12–13 块评审 #3）
      const external = tainted || from.trust.kind !== "owner" || hasLimits(o.root, from.persona);
      const head = `[${from.persona} 发来的消息。你在这里的回复主人看得到、${from.persona} 看不到；要回它用 send]`;
      sent++;
      const p = t.send(`${head}\n${text}`, { source: "persona", mode: "followUp", external, ...(msgId ? { msgId } : {}) });
      pending.add(p);
      void p.finally(() => pending.delete(p)).catch(() => {});
      await p;
    },
    async spentToday() {
      const today = localDate(new Date(), tz);
      return (await allEvents()).reduce((s, e) => s + (e.type === "budget/charged" && localDate(new Date(e.ts), tz) === today ? e.usd : 0), 0);
    },
    async settled() {
      // 一整遍等下来没有新消息发出，才算都停下了；某条线出错不卡住退出
      for (let before = -1; before !== sent; ) {
        before = sent;
        await Promise.allSettled([...pending]);
        await Promise.allSettled([...threads.values()].map(async (t) => (await t).whenIdle()));
      }
    },
  };
}
