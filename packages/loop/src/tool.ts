import type { ImageContent, TextContent, Tool } from "@earendil-works/pi-ai";
import type { ThreadKey } from "@retinuum/core";

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  key: ThreadKey;
}

export type ToolOutput = { content: (TextContent | ImageContent)[]; isError?: boolean };

export interface ToolDefinition<A = any> {
  /** 给模型看的：name、description、parameters（JSON Schema）。 */
  tool: Tool;
  /** 能否安全重跑：续跑时遇到"开始了但没结果"的调用，幂等的重跑，不幂等的判为中断。 */
  idempotent: boolean;
  execute(args: A, ctx: ToolContext): Promise<ToolOutput>;
}
