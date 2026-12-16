/**
 * 压缩评测：pnpm compact-eval --model <provider/id> [--fixtures <dir>] [--out <file>]
 * API key 按 pi-ai 的默认方式从环境变量读（如 ANTHROPIC_API_KEY、DEEPSEEK_API_KEY）。
 * 阿里云百炼：--model bailian/<模型名>，key 放 DASHSCOPE_API_KEY；目前只挂了 DeepSeek 系列（沿用 pi-ai 内置的模型定义，换成百炼的 OpenAI 兼容地址）。
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createLlmClient, loadModels, resolveModel } from "@retinuum/core";
import { loadFixtures, renderReport, runFixture, type Report } from "./eval.ts";

const root = resolve(import.meta.dirname, "../../..");
const { values } = parseArgs({
  options: {
    model: { type: "string", default: process.env.RETINUUM_MODEL },
    fixtures: { type: "string", default: join(import.meta.dirname, "../fixtures") },
    out: { type: "string" },
  },
});
if (!values.model) {
  console.error("用法：pnpm compact-eval --model <provider/id>，例如 bailian/deepseek-v4-pro");
  process.exit(2);
}
const models = loadModels();
let model;
try {
  model = resolveModel(models, values.model);
} catch (err) {
  console.error((err as Error).message);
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
