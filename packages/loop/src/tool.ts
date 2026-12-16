import type { ImageContent, TextContent, Tool } from "@earendil-works/pi-ai";
import type { ProcessInfo, ThreadKey } from "@retinuum/core";

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  key: ThreadKey;
  /** 工具起了独立进程组时调用（先于命令结束），记进日志；进程被杀后续跑时据此清理残留。 */
  onProcess?: (p: ProcessInfo) => Promise<void>;
}

export type ToolOutput = { content: (TextContent | ImageContent)[]; isError?: boolean };

export interface ToolDefinition<A = any> {
  /** 给模型看的：name、description、parameters（JSON Schema）。 */
  tool: Tool;
  /** 能否安全重跑：续跑时遇到"开始了但没结果"的调用，幂等的重跑，不幂等的判为中断。 */
  idempotent: boolean;
  execute(args: A, ctx: ToolContext): Promise<ToolOutput>;
}
