/**
 * MCP 桥：Claude Code / Cursor 拉起的 stdio 进程，连上网关，把分身当工具给它们用。
 *   RETINUUM_TOKEN=<adapter 令牌> pnpm mcp [--gateway ws://127.0.0.1:7421]
 * 令牌：pnpm gateway clients add claude --prefix mcp-claude- --trust owner
 * stdout 只放 MCP 协议数据，日志写 stderr；stdin 关了（客户端退出）或和网关断了就退出。
 */
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { connectGateway } from "@retinuum/home";
import { createMcpBridge } from "./bridge.ts";

const { values } = parseArgs({ options: { gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" } } });
const token = process.env.RETINUUM_TOKEN;
if (!token) {
  console.error("要设 RETINUUM_TOKEN（pnpm gateway clients add claude --prefix mcp-claude- --trust owner 给的令牌）");
  process.exit(1);
}
const home = await connectGateway(values.gateway, token, {
  onClose: (why) => {
    console.error(`和网关断开了（${why}），退出`);
    process.exit(1);
  },
}).catch((err) => {
  console.error(`连不上网关 ${values.gateway}：${err instanceof Error ? err.message : err}（先 pnpm gateway）`);
  process.exit(1);
});
let factory;
try {
  factory = createMcpBridge(home);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
serveStdio(factory, { onerror: (err) => console.error(`[mcp] ${err.message}`) });
process.stdin.on("close", () => process.exit(0));
console.error(`MCP 桥已连上网关 ${values.gateway} · ${home.client} · 线 ${home.scope?.threadPrefix}main`);
