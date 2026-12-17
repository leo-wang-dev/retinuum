import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { ToolDefinition } from "@retinuum/loop";
import type { Household } from "./household.ts";
import { agentFile, MAIN } from "./profile.ts";

const params = obj({
  to: str({ description: "分身 id" }),
  text: str({ description: "消息内容（对方看不到你的对话）" }),
});

/** send：给另一个分身发消息，不等回复；对方回你时会作为新消息来。 */
export function sendTool(home: Household): ToolDefinition<Static<typeof params>> {
  return {
    tool: { name: "send", description: "给另一个分身发消息，不等回复；对方回你时会作为新消息来。", parameters: params },
    // 带工具调用编号投递，对方收件箱按编号去重：续跑重做也只投一次
    idempotent: true,
    async execute({ to, text }, ctx) {
      try {
        // 宿主没告诉沾没沾染：按沾染算（宁可多标外部）
        await home.send(ctx.key, to, text, ctx.tainted ?? true, ctx.callId && `send:${ctx.key.persona}/${ctx.key.thread}/${ctx.callId}`);
        return { content: [{ type: "text", text: `已发给 ${to}。` }] };
      } catch (err) {
        return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
      }
    },
  };
}

/** 系统提示词里关于一家子的事实：你是谁、你的做法文件、还有哪些分身。每轮开始取一次，新建的分身下一轮就看得到。 */
export function householdFacts(home: Household, root: string, self: string): string {
  const me = home.personas().find((p) => p.id === self);
  const others = home.personas().filter((p) => p.id !== self);
  return [
    `## 你是谁\n你是分身 ${self}${self === MAIN ? "，主人日常和你说话" : ""}。你的做法写在 ${agentFile(root, self)}（每轮开头读进来，你可以改）。`,
    me?.instructions ? `## 你的做法\n${me.instructions}` : "",
    `## 其他分身\n${others.length ? others.map((p) => `- ${p.id}${p.instructions ? `：${p.instructions.split("\n")[0]!.slice(0, 80)}` : ""}`).join("\n") : "（还没有）"}\n新建分身：写出 ${agentFile(root, "<id>")}（id 小写字母开头）。`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
