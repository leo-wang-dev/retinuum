import { createModels, createProvider, envApiKeyAuth, type Api, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

const BAILIAN_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
/** pi-ai 目录里的名字 → 百炼上的名字（不同的才列）。 */
const BAILIAN_IDS: Record<string, string> = { "deepseek-flash": "deepseek-v4.1-flash" };

/** 阿里云百炼（OpenAI 兼容）：目前只挂 DeepSeek 系列，沿用 pi-ai 内置的模型定义，换成百炼地址；key 读 DASHSCOPE_API_KEY。 */
function bailianProvider(m: Models) {
  return createProvider({
    id: "bailian",
    name: "阿里云百炼",
    baseUrl: BAILIAN_URL,
    auth: { apiKey: envApiKeyAuth("Bailian API key", ["DASHSCOPE_API_KEY"]) },
    models: m.getModels("deepseek").map((x): Model<"openai-completions"> => ({
      ...(x as Model<"openai-completions">),
      id: BAILIAN_IDS[x.id] ?? x.id,
      provider: "bailian",
      baseUrl: BAILIAN_URL,
    })),
    api: openAICompletionsApi(),
  });
}

/** pi-ai 内置服务商 + 百炼。API key 都从环境变量读。 */
export function loadModels(): Models {
  const models = createModels();
  for (const p of builtinProviders()) models.setProvider(p);
  models.setProvider(bailianProvider(models));
  return models;
}

/** 按 "provider/id" 找模型；找不到时抛错，错误信息里列出这个服务商下可用的模型。 */
export function resolveModel(models: Models, spec: string): Model<Api> {
  const i = spec.indexOf("/");
  const provider = spec.slice(0, i);
  const model = i > 0 ? models.getModel(provider, spec.slice(i + 1)) : undefined;
  if (!model) {
    const ids = i > 0 ? models.getModels(provider).map((m) => m.id) : [];
    throw new Error(`找不到模型 ${spec}（格式 provider/id）。${provider || "?"} 下可用：${ids.join(", ") || "（没有这个服务商）"}`);
  }
  return model;
}
