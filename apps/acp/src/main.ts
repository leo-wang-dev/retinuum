/**
 * ACP 桥：编辑器拉起的 stdio 进程，连上网关，把分身当 ACP Agent 用。
 *   RETINUUM_TOKEN=<adapter 令牌> pnpm acp [--gateway ws://127.0.0.1:7421]
 * 令牌：pnpm gateway clients add zed --prefix acp-zed- --trust owner
 * stdout 只放 ACP 协议数据（ndjson），日志写 stderr；stdin 关了或和网关断了就退出。
 */
import { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { connectGateway } from "@retinuum/home";
import { createAcpBridge } from "./bridge.ts";

const { values } = parseArgs({ options: { gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" } } });
const token = process.env.RETINUUM_TOKEN;
if (!token) {
  console.error("要设 RETINUUM_TOKEN（pnpm gateway clients add zed --prefix acp-zed- --trust owner 给的令牌）");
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
let app;
try {
  app = createAcpBridge(home, { log: (s) => console.error(`[acp] ${s}`) });
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
const conn = app.connect(ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
void conn.closed.then(() => process.exit(0));
process.stdin.on("close", () => process.exit(0));
console.error(`ACP 桥已连上网关 ${values.gateway} · ${home.client}`);
