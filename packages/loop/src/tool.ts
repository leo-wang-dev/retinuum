import type { ImageContent, TextContent, Tool } from "@earendil-works/pi-ai";
import type { ProcessInfo, ThreadKey } from "@retinuum/core";

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  key: ThreadKey;
  /** 工具起了独立进程组时调用（先于命令结束），记进日志；进程被杀后续跑时据此清理残留。 */
  onProcess?: (p: ProcessInfo) => Promise<void>;
  /** 权限档案限定的域名（不填不限）：联网工具每一跳都要检查。 */
  domains?: string[];
  /** 这一轮是否沾过外部内容（给别的分身发消息时，标记跟着消息走）。 */
  tainted?: boolean;
  /** 这次工具调用的编号：要把动作做成幂等时当去重键（续跑重做也只生效一次）。 */
  callId?: string;
}

/** external：这次的输出含外部内容（工具已自行包好标记），会让上下文沾染。 */
/** 这次调用能不能安全重跑（idempotent 可以是按参数定的函数）。 */
export const isIdempotent = (def: ToolDefinition | undefined, args: unknown): boolean => (typeof def?.idempotent === "function" ? def.idempotent(args) : (def?.idempotent ?? false));

export type ToolOutput = { content: (TextContent | ImageContent)[]; isError?: boolean; external?: boolean };

export interface ToolDefinition<A = any> {
  /** 给模型看的：name、description、parameters（JSON Schema）。 */
  tool: Tool;
  /** 能否安全重跑：续跑时遇到"开始了但没结果"的调用，幂等的重跑，不幂等的判为中断。函数形式按参数定（GET 幂等、POST 不是）。 */
  idempotent: boolean | ((args: A) => boolean);
  /** 对外动作或会留下后续指令（发消息、联网执行命令、建定时任务）：本轮沾了外部内容后一律先问主人。
   *  函数形式按这次的参数定（只看参数，不能有副作用）：比如带了密钥仓库引用、不是 GET 的请求才算。 */
  outbound?: boolean | ((args: A) => boolean);
  /** 不可逆（付款、删除）：默认每次都问，主人选"以后都允许"后不再问。 */
  irreversible?: boolean;
  /** 这次调用要先问主人吗：返回理由就问（"以后都允许"不算数），不返回按通常规则。只看参数，不能有副作用。 */
  ask?(args: A, cwd: string): string | undefined;
  /** 结果是外部内容（网页、搜索结果）：用标记包起来，并让本轮"沾了外部内容"。 */
  external?: boolean;
  /** 执行超时，缺省 10 分钟。 */
  timeoutMs?: number;
  execute(args: A, ctx: ToolContext): Promise<ToolOutput>;
}
