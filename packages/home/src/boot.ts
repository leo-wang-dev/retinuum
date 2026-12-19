import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseVault } from "@retinuum/sandbox";
import type { HomeOptions } from "./index.ts";

/** 终端和网关共用的启动设置：长期记忆、沙箱从命令行开关和环境变量来。 */
export function bootOptions(o: { noClaudeMem: boolean; sandbox: boolean }): Pick<HomeOptions, "claudeMem" | "sandbox"> {
  if (!o.sandbox && process.env.RETINUUM_VAULT) console.error("RETINUUM_VAULT 只在开了 --sandbox 时起作用，这次没开");
  return {
    claudeMem:
      !o.noClaudeMem && process.env.DASHSCOPE_API_KEY
        ? {
            port: Number(process.env.RETINUUM_CLAUDE_MEM_PORT ?? 37811),
            bun: process.env.RETINUUM_BUN,
            llm: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: process.env.DASHSCOPE_API_KEY, model: process.env.RETINUUM_MEMORY_MODEL ?? "deepseek-v4.1-flash" },
          }
        : undefined,
    sandbox: o.sandbox ? { vault: parseVault(process.env.RETINUUM_VAULT) } : undefined,
  };
}

/** 网关口令：环境变量 RETINUUM_GATEWAY_TOKEN，没有就用 <data>/gateway.token（第一次生成，只有自己能读）。 */
export function gatewayToken(data: string, o: { create?: boolean } = {}): string {
  if (process.env.RETINUUM_GATEWAY_TOKEN) return process.env.RETINUUM_GATEWAY_TOKEN;
  const file = join(data, "gateway.token");
  // 客户端（渠道、终端 --connect）不生成：--data 写错时生成一个新口令只会换来「口令不对」
  if (!existsSync(file) && o.create === false) throw new Error(`${file} 不存在：--data 要和网关用的一样（或者设 RETINUUM_GATEWAY_TOKEN）`);
  if (!existsSync(file)) {
    mkdirSync(data, { recursive: true });
    writeFileSync(file, randomBytes(24).toString("base64url"), { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return readFileSync(file, "utf8").trim();
}
