/**
 * 网关：一家子分身常驻在这个进程里跑（定时任务按点触发、渠道的消息随时进来），客户端经 WebSocket 连进来。
 *   pnpm gateway [--data ./data] [--port 7421] [--model …] [--sandbox] [--no-claude-mem]
 *   终端连上来：pnpm chat --connect ws://127.0.0.1:7421 --data ./data（口令从 data/gateway.token 读）
 * 口令：环境变量 RETINUUM_GATEWAY_TOKEN，没有就用 data/gateway.token（第一次生成）。默认只听本机。
 * 同一个数据目录只能开一个（data/home.lock）。交给守护进程（pm2、systemd）时让它直接跑 node/tsx，
 * 不要经过 pnpm/npx：只杀到外壳的话真正的网关还活着。
 */
import { createServer } from "node:net";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createLlmClient, loadModels, resolveModel } from "@retinuum/core";
import { bootOptions, gatewayToken, serveGateway, startHome } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    data: { type: "string", default: "./data" },
    port: { type: "string", default: process.env.RETINUUM_GATEWAY_PORT ?? "7421" },
    host: { type: "string", default: "127.0.0.1" },
    model: { type: "string", default: process.env.RETINUUM_MODEL ?? "bailian/deepseek-v4.1-flash" },
    "no-claude-mem": { type: "boolean", default: false },
    sandbox: { type: "boolean", default: false },
  },
});
const data = resolve(values.data);
// 端口先试一下：占着的话现在就退，别等把各条线（定时任务、没跑完的轮）都拉起来、花了模型的钱再退
await new Promise<void>((ok) => {
  const probe = createServer()
    .once("error", (err) => {
      console.error(`起不来：端口 ${values.host}:${values.port} 用不了（${(err as NodeJS.ErrnoException).code}）`);
      process.exit(1);
    })
    .listen(Number(values.port), values.host, () => probe.close(() => ok()));
});
const models = loadModels();
const home = await startHome({ data, llm: createLlmClient(models, resolveModel(models, values.model)), ...bootOptions({ noClaudeMem: values["no-claude-mem"], sandbox: values.sandbox }) }).catch((err) => {
  console.error(`起不来：${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
home.subscribe((e) => {
  if (e.type === "notice") console.log(`[提醒] ${e.text}`);
  else if (e.type === "event" && (e.event.type === "turn/end" || e.event.type === "approval/requested")) console.log(`[${e.key.persona}/${e.key.thread}] ${e.event.type}`);
});
const gw = await serveGateway(home, { token: gatewayToken(data), port: Number(values.port), host: values.host });
console.log(`Retinuum 网关 · ${values.model} · 数据 ${data} · ws://${values.host}:${gw.port} · 长期记忆 ${home.memory ? "开" : "关"} · 沙箱 ${home.sandbox ? "开" : "关"}`);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  console.log("[停下：等各条线跑完…]");
  await gw.close();
  await home.stop();
  process.exit(0);
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void stop());
