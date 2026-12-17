import type { ThreadKey } from "@retinuum/core";
import type { ThreadRunner } from "@retinuum/loop";
import { loadPersonas, type Persona } from "./profile.ts";

export interface HouseholdOptions {
  /** 分身目录（personas/<id>/AGENT.md）。 */
  root: string;
  /** 开一条对话线（建日志、配工具、建 ThreadRunner），由程序提供。 */
  open(key: ThreadKey, persona: Persona): Promise<ThreadRunner>;
  /** 主人的身份 id（每个分身和主人私聊那条线的 trust.id）。 */
  ownerId?: string;
  /** 分身之间连续多少条消息（中间主人没说话）就停下，缺省 20（同 Grok Bot）。 */
  maxBotMessages?: number;
  /** 到了上限：告诉主人。 */
  onLimit?(text: string): void;
}

export interface Household {
  personas(): Persona[];
  /** 拿到（必要时开出）一条对话线。 */
  thread(key: ThreadKey): Promise<ThreadRunner>;
  /** 某分身和主人的私聊：它唯一的收件箱，别的分身的消息也投在这里。 */
  ownerDm(persona: string): ThreadKey;
  /** 给分身发一条消息（不等回复）。tainted：发送这一轮沾过外部内容，标记跟着消息走。 */
  send(from: ThreadKey, to: string, text: string, tainted: boolean): Promise<void>;
  /** 等所有线停下（测试和退出时用）。 */
  settled(): Promise<void>;
}

/**
 * 一家子分身。框架只管三件模型管不了的事：消息送到、外部内容的标记跟着走、分身之间互发不停时刹车。
 * 谁跟谁说、说什么、要不要转告主人，都是模型自己的事。
 */
export function createHousehold(o: HouseholdOptions): Household {
  const max = o.maxBotMessages ?? 20;
  const threads = new Map<string, Promise<ThreadRunner>>();
  const pending = new Set<Promise<unknown>>();
  let botMessages = 0; // 上次主人说话以来，分身之间发了几条
  let sent = 0; // 一共发过几条（settled 据此判断等的这一遍里有没有新消息）
  const ownerDm = (persona: string): ThreadKey => ({ persona, thread: "owner-dm", trust: { kind: "owner", id: o.ownerId ?? "owner" } });

  function thread(key: ThreadKey): Promise<ThreadRunner> {
    const k = `${key.persona}/${key.thread}`;
    const had = threads.get(k);
    if (had) return had;
    const p = (async () => {
      const ps = loadPersonas(o.root).find((x) => x.id === key.persona);
      if (!ps) throw new Error(`没有分身 ${key.persona}`);
      const t = await o.open(key, ps);
      t.subscribe((e) => {
        if (e.type === "logged" && e.event.type === "inbox/received" && e.event.source === "owner") botMessages = 0;
      });
      return t;
    })();
    threads.set(k, p);
    p.catch(() => threads.delete(k));
    return p;
  }

  return {
    personas: () => loadPersonas(o.root),
    thread,
    ownerDm,
    async send(from, to, text, tainted) {
      if (to === from.persona) throw new Error("不能发给自己。");
      if (!loadPersonas(o.root).some((p) => p.id === to)) throw new Error(`没有分身 ${to}。现有：${loadPersonas(o.root).map((p) => p.id).join(", ")}`);
      if (++botMessages > max) {
        if (botMessages === max + 1) o.onLimit?.(`分身之间已经连续发了 ${max} 条消息，停下了，等你说话再继续（最后一条：${from.persona} → ${to}）。`);
        throw new Error(`分身之间已经连续发了 ${max} 条消息，先停下，已经告诉主人；等主人说话再继续。`);
      }
      const t = await thread(ownerDm(to));
      // 群线、访客线里发出的消息，内容受外人影响；和本轮沾染一样按外部内容对待
      const external = tainted || from.trust.kind !== "owner";
      const head = `[${from.persona} 发来的消息。你在这里的回复主人看得到、${from.persona} 看不到；要回它用 send]`;
      sent++;
      const p = t.send(`${head}\n${text}`, { source: "persona", mode: "followUp", external });
      pending.add(p);
      void p.finally(() => pending.delete(p)).catch(() => {});
      await p;
    },
    async settled() {
      // 一整遍等下来没有新消息发出，才算都停下了
      for (let before = -1; before !== sent; ) {
        before = sent;
        await Promise.all([...pending]);
        await Promise.all([...threads.values()].map(async (t) => (await t).whenIdle()));
      }
    },
  };
}
