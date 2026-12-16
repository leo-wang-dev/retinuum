/**
 * 压缩评测：pnpm compact-eval --model <provider/id> [--fixtures <dir>] [--out <file>]
 * API key 按 pi-ai 的默认方式从环境变量读（如 ANTHROPIC_API_KEY、DEEPSEEK_API_KEY）。
 * 阿里云百炼：--model bailian/<模型名>，key 放 DASHSCOPE_API_KEY；目前只挂了 DeepSeek 系列（沿用 pi-ai 内置的模型定义，换成百炼的 OpenAI 兼容地址）。
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createModels, createProvider, envApiKeyAuth, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { createLlmClient } from "@retinuum/core";
import { loadFixtures, renderReport, runFixture, type Report } from "./eval.ts";

const root = resolve(import.meta.dirname, "../../..");
const { values } = parseArgs({
  options: {
    model: { type: "string", default: process.env.RETINUUM_MODEL },
    fixtures: { type: "string", default: join(import.meta.dirname, "../fixtures") },
    out: { type: "string" },
  },
});
if (!values.model?.includes("/")) {
  console.error("用法：pnpm compact-eval --model <provider/id>，例如 anthropic/claude-sonnet-4-5");
  process.exit(2);
}
const [provider, ...rest] = values.model.split("/");
const models = createModels();
for (const p of builtinProviders()) models.setProvider(p);
models.setProvider(bailianProvider(models));
const model = models.getModel(provider!, rest.join("/"));
if (!model) {
  console.error(`找不到模型 ${values.model}。${provider} 下可用：${models.getModels(provider).map((m) => m.id).join(", ") || "（没有这个服务商）"}`);
  process.exit(2);
}

const llm = createLlmClient(models, model);
const work = await mkdtemp(join(tmpdir(), "rt-compact-eval-"));
const reports: Report[] = [];
for (const fx of await loadFixtures(values.fixtures)) {
  console.error(`[${fx.name}] 跑 ${fx.questions.length} 题…`);
  const r = await runFixture(llm, fx, work);
  console.error(`[${fx.name}] ${r.verdicts.filter((v) => v.correct).length}/${r.verdicts.length}`);
  reports.push(r);
}
const md = renderReport(values.model, reports);
const out = values.out ?? join(root, "docs/evals", `compact-${new Date().toISOString().slice(0, 10)}-${values.model.replace(/\//g, "_")}.md`);
await mkdir(dirname(out), { recursive: true });
await writeFile(out, md);
console.log(md);
console.error(`报告：${out}\n日志：${work}`);

/** 阿里云百炼（OpenAI 兼容）上的 DeepSeek 模型。 */
function bailianProvider(m: Models) {
  const baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1";
  return createProvider({
    id: "bailian",
    name: "阿里云百炼",
    baseUrl,
    auth: { apiKey: envApiKeyAuth("Bailian API key", ["DASHSCOPE_API_KEY"]) },
    models: m.getModels("deepseek").map((x): Model<"openai-completions"> => ({ ...(x as Model<"openai-completions">), provider: "bailian", baseUrl })),
    api: openAICompletionsApi(),
  });
}
