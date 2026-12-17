import { bool, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition, ToolOutput } from "@retinuum/loop";
import type { Household } from "./household.ts";
import { createPersona } from "./profile.ts";

const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });
const fail = (err: unknown): ToolOutput => ({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });

const delegateParams = obj({
  to: str({ description: "派给哪个分身（id）" }),
  task: str({ description: "要对方做什么，写清楚要交回什么" }),
  context: opt(str({ description: "交接说明：对方需要知道的背景（对方看不到你的对话，只看得到这里写的）" })),
});

/** delegate：派活给另一个分身。立刻返回；结果做完后作为新一轮回到这条对话。 */
export function delegateTool(home: Household): ToolDefinition<Static<typeof delegateParams>> {
  return {
    tool: {
      name: "delegate",
      description: "派活给另一个分身（现有分身见系统提示词里的「其他分身」），它在自己那边做，做完结果会作为新消息回到这里（不用等，也不要反复查）。对方看不到你的对话，背景写进 context。一件活派一次，要追问就再派一次。",
      parameters: delegateParams,
    },
    idempotent: false,
    async execute({ to, task, context }, ctx) {
      try {
        const id = await home.delegate(ctx.key, { to, task, context, tainted: ctx.tainted ?? false });
        return ok(`已派给 ${to}（第 ${id} 件）。不用等，做完结果会自己回来；先做别的或结束这一轮。`);
      } catch (err) {
        return fail(err);
      }
    },
  };
}

/**
 * 系统提示词里的「其他分身」一段：每轮开始取一次，新开的分身下一轮就看得到
 * （工具说明在开线时就定死了，所以列表不放那里）。
 */
export function householdDirectory(home: Household, self: string): string {
  const others = home.personas().filter((p) => p.id !== self);
  if (others.length === 0) return "";
  const lines = others.map((p) => `- ${p.id}（${p.name}）${p.instructions ? `：${p.instructions.split("\n")[0]!.slice(0, 80)}` : ""}`);
  return ["## 其他分身", "需要时用 delegate 派活给它们（写清交接说明）：", ...lines].join("\n");
}

const reportParams = obj({
  text: str({ description: "要汇报的事，写成主分身不看上下文也能懂的一段话" }),
  urgent: opt(bool({ description: "急事（主人得马上知道）设 true：会立刻直接告诉主人" })),
});

/** report：分身向主分身汇报；急事直接告诉主人。 */
export function reportTool(home: Household): ToolDefinition<Static<typeof reportParams>> {
  return {
    tool: {
      name: "report",
      description: "向主分身汇报（主分身决定要不要转告主人）。急事（主人得马上知道）设 urgent，会立刻直接告诉主人。",
      parameters: reportParams,
    },
    idempotent: false,
    async execute({ text, urgent }, ctx) {
      try {
        await home.report(ctx.key, { text, urgent: urgent ?? false, tainted: ctx.tainted ?? false });
        return ok(urgent ? "已直接告诉主人，也抄给了主分身。" : "已交给主分身。");
      } catch (err) {
        return fail(err);
      }
    },
  };
}

const spawnParams = obj({
  task: str({ description: "让后台小助手做什么，写清楚要交回什么" }),
  context: opt(str({ description: "它需要知道的背景（它看不到你的对话）" })),
});

/** spawn：在自己内部派一个后台小助手。 */
export function spawnTool(home: Household): ToolDefinition<Static<typeof spawnParams>> {
  return {
    tool: {
      name: "spawn",
      description: "派一个后台小助手去做一件耗时的事（查资料、整理），它做完结果会作为新消息回到这里。它看不到你的对话，背景写进 context。",
      parameters: spawnParams,
    },
    idempotent: false,
    async execute({ task, context }, ctx) {
      try {
        const id = await home.spawn(ctx.key, { task, context, tainted: ctx.tainted ?? false });
        return ok(`后台小助手已开始（第 ${id} 件），做完结果会自己回来。`);
      } catch (err) {
        return fail(err);
      }
    },
  };
}

const proposeParams = obj({
  id: str({ description: "新分身的 id：小写字母开头，字母数字连字符" }),
  name: str({ description: "新分身的名字" }),
  instructions: str({ description: "做法说明：它长期负责什么、怎么做" }),
  reason: str({ description: "为什么建议开这个分身（给主人看）" }),
});

/** persona_propose：主分身建议开一个新分身，主人批了才建（设计文档 5.10）。 */
export function personaProposeTool(o: { root: string }): ToolDefinition<Static<typeof proposeParams>> {
  return {
    tool: {
      name: "persona_propose",
      description: "建议开一个新分身，把需要长期坚持的一类活拆出去（会先问主人，主人同意才建）。刚建时只需要名字和做法说明。",
      parameters: proposeParams,
    },
    idempotent: false,
    // 不可逆一类：每次都弹审批卡给主人
    irreversible: true,
    async execute({ id, name, instructions }) {
      try {
        const p = createPersona(o.root, { id, name, instructions });
        return ok(`分身 ${p.id}（${p.name}）建好了。可以用 delegate 派活给它。`);
      } catch (err) {
        return fail(err);
      }
    },
  };
}
