import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";

export type LlmDelta = { kind: "text" | "thinking"; delta: string };

export interface LlmClient {
  readonly modelId: string;
  /** 模型的上下文窗口和最大输出（token），用于压缩阈值。 */
  readonly contextWindow: number;
  readonly maxOutput: number;
  /** 流式调用；增量只往外推（给界面看），不落日志。出错时返回 stopReason 为 error/aborted 的消息，不抛。 */
  call(ctx: Context, opts: { signal?: AbortSignal; onDelta?: (d: LlmDelta) => void }): Promise<AssistantMessage>;
}

export function createLlmClient(models: Models, model: Model<Api>): LlmClient {
  return {
    modelId: `${model.provider}/${model.id}`,
    contextWindow: model.contextWindow,
    maxOutput: model.maxTokens,
    async call(ctx, { signal, onDelta }) {
      const stream = models.stream(model, ctx, { signal });
      if (onDelta) {
        for await (const ev of stream) {
          if (ev.type === "text_delta") onDelta({ kind: "text", delta: ev.delta });
          else if (ev.type === "thinking_delta") onDelta({ kind: "thinking", delta: ev.delta });
        }
      }
      return stream.result();
    },
  };
}
