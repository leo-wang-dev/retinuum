import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { createLlmClient, openJsonlEventLog, type EventLog, type ThreadKey } from "@retinuum/core";
import type { ThreadConfig, ToolDefinition } from "../src/index.ts";

export const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };

export const echoTool: ToolDefinition<{ text: string }> = {
  tool: { name: "echo", description: "echo text", parameters: obj({ text: str() }) },
  idempotent: true,
  async execute({ text }) {
    return { content: [{ type: "text", text }] };
  },
};

export const boomTool: ToolDefinition = {
  tool: { name: "boom", description: "always throws", parameters: obj({}) },
  idempotent: false,
  async execute() {
    throw new Error("kaboom");
  },
};

export async function tempLogPath() {
  return join(await mkdtemp(join(tmpdir(), "retinuum-thread-")), "t.jsonl");
}

/** faux 模型 + 临时日志 + 默认配置；返回可覆盖的 cfg。 */
export async function harness(
  tools: ToolDefinition[] = [echoTool, boomTool],
  path?: string,
  fauxOptions?: Parameters<typeof fauxProvider>[0],
) {
  const faux = fauxProvider(fauxOptions);
  const models = createModels();
  models.setProvider(faux.provider);
  const log: EventLog = await openJsonlEventLog(path ?? (await tempLogPath()), key);
  const cfg: ThreadConfig = {
    log,
    llm: createLlmClient(models, faux.getModel()),
    tools,
    systemPrompt: "you are main",
    cwd: tmpdir(),
    inbox: { debounceMs: 0 }, // 测试默认不等合并窗口；专门测合并的用例自己设
  };
  return { faux, log, cfg };
}

export async function types(log: EventLog) {
  return (await log.readAll()).map((e) => e.type);
}

/** faux 不算钱；测试里给每次调用记上固定花费。 */
export function withCost(llm: import("@retinuum/core").LlmClient, usd: number): import("@retinuum/core").LlmClient {
  return {
    modelId: llm.modelId,
    contextWindow: llm.contextWindow,
    maxOutput: llm.maxOutput,
    async call(ctx, opts) {
      const m = await llm.call(ctx, opts);
      return { ...m, usage: { ...m.usage, cost: { ...m.usage.cost, total: usd } } };
    },
  };
}
