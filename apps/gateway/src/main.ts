/**
 * 网关：一家子分身常驻在这个进程里跑（定时任务按点触发、渠道的消息随时进来），客户端经 WebSocket 连进来。
 *   pnpm gateway [--data ./data] [--port 7421] [--model …] [--sandbox] [--no-claude-mem]
 *   终端连上来：pnpm chat --connect ws://127.0.0.1:7421 --data ./data（口令从 data/gateway.token 读）
 * 口令：环境变量 RETINUUM_GATEWAY_TOKEN，没有就用 data/gateway.token（第一次生成）。默认只听本机。
 * 管令牌和 webhook（网关开着也能改，立刻生效）：
 *   pnpm gateway clients add <名字> --role adapter --prefix mcp- --trust owner|visitor [--as-owner] [--data ./data]
 *   pnpm gateway clients add phone --role node   设备节点（手机 App 也能在设置里自己要一把）
 *   pnpm gateway clients list | revoke <名字>
 *   pnpm gateway hooks add <名字> --persona main --signature github|standard|bearer [--events push,issues]
 *   pnpm gateway hooks list | remove <名字>
 *   pnpm gateway pair --name iphone [--url https://<主机>]   一次性配对链接（10 分钟、用一次），手机或浏览器打开就配好
 * HTTP 接口（同一个端口，令牌用上面 clients 建的）：/hooks/<名字>、/v1/models、/v1/chat/completions（OpenAI 兼容）、
 *   /.well-known/agent-card.json + /a2a（A2A；对端建成访客：clients add peerX --prefix peerX- --trust visitor）
 * 手机 App（apps/mobile）的通知走 APNs 直连：RETINUUM_APNS_KEY_FILE/_KEY_ID/_TEAM_ID/_TOPIC（+ _ENV=production），见 docs/block12-decisions.md。
 * 控制台：网关在 / 提供（apps/web 构建出的 dist；pnpm gateway 会先构建）。手机用要 HTTPS：tailscale serve --bg --https=443 http://127.0.0.1:7421
 * 同一个数据目录只能开一个（data/home.lock）。交给守护进程（pm2、systemd）时让它直接跑 node/tsx，
 * 不要经过 pnpm/npx：只杀到外壳的话真正的网关还活着。
 */
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createLlmClient, loadModels, resolveModel } from "@retinuum/core";
import { a2aRoute, addHook, apnsConfigFromEnv, bailianTranscriber, openaiRoute, readHooks, removeHook, startApns, startPush, staticRoute, uploadRoute, webhookRoute, type HookSignature } from "@retinuum/adapters";
import { bootOptions, createDevices, createPairing, gatewayToken, openClients, pairRoute, serveGateway, startHome, type ClientRole } from "@retinuum/home";
import qrcode from "qrcode-terminal";

const [cmd, sub, name] = process.argv.slice(2);
if (cmd === "pair") {
  const { values: v } = parseArgs({ args: process.argv.slice(3), options: { data: { type: "string", default: "./data" }, name: { type: "string" }, url: { type: "string" } } });
  if (!v.name) {
    console.error("要 --name <设备名>");
    process.exit(1);
  }
  const data = resolve(v.data);
  mkdirSync(data, { recursive: true });
  const link = `${(v.url ?? `http://127.0.0.1:${process.env.RETINUUM_GATEWAY_PORT ?? 7421}`).replace(/\/$/, "")}/pair#${createPairing(data, v.name)}`;
  console.log(`给 ${v.name} 的配对链接（10 分钟内、只能用一次）：\n${link}`);
  qrcode.generate(link, { small: true }, (q) => console.log(q));
  process.exit(0);
}
if (cmd === "clients" || cmd === "hooks") {
  const { values: v } = parseArgs({
    args: process.argv.slice(4 + (name && !name.startsWith("--") ? 1 : 0)),
    options: { data: { type: "string", default: "./data" }, role: { type: "string" }, prefix: { type: "string" }, trust: { type: "string" }, "as-owner": { type: "boolean" }, persona: { type: "string", default: "main" }, signature: { type: "string", default: "github" }, events: { type: "string" } },
  });
  const data = resolve(v.data);
  mkdirSync(data, { recursive: true });
  try {
    if (cmd === "clients") {
      const clients = openClients(data);
      if (sub === "add" && name) {
        const role = (v.role ?? "adapter") as ClientRole;
        const scope = role === "adapter" ? { threadPrefix: v.prefix ?? `${name}-`, trust: (v.trust ?? "owner") as "owner" | "visitor", ...(v["as-owner"] ? { asOwner: true } : {}) } : undefined;
        console.log(`令牌（只显示这一次）：${clients.add(name, role, scope)}`);
      } else if (sub === "revoke" && name) console.log(clients.revoke(name) ? `已吊销 ${name}（正连着的会被断开）` : `没有 ${name}`);
      else for (const c of clients.list()) console.log(`${c.name}\t${c.role}\t${c.scope ? `${c.scope.threadPrefix} ${c.scope.trust}${c.scope.asOwner ? " 算主人原话" : ""}` : ""}\t${c.created}`);
    } else {
      if (sub === "add" && name) {
        const h = addHook(data, { name, persona: v.persona, signature: v.signature as HookSignature, ...(v.events ? { events: v.events.split(",") } : {}) });
        console.log(`POST /hooks/${h.name} → 分身 ${h.persona}，签名 ${h.signature}\n密钥（只显示这一次）：${h.secret}`);
      } else if (sub === "remove" && name) console.log(removeHook(data, name) ? `已删 ${name}` : `没有 ${name}`);
      else for (const h of readHooks(data)) console.log(`${h.name}\t→ ${h.persona}\t${h.signature}${h.events ? `\t${h.events.join(",")}` : ""}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
  process.exit(0);
}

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
// 设备节点（手机 App 开「设备节点」后连上来）：主人域的线上有 device 工具
const devices = createDevices();
const home = await startHome({ data, devices, llm: createLlmClient(models, resolveModel(models, values.model)), ...bootOptions({ noClaudeMem: values["no-claude-mem"], sandbox: values.sandbox }) }).catch((err) => {
  console.error(`起不来：${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
home.subscribe((e) => {
  if (e.type === "notice") console.log(`[提醒] ${e.text}`);
  else if (e.type === "event" && (e.event.type === "turn/end" || e.event.type === "approval/requested")) console.log(`[${e.key.persona}/${e.key.thread}] ${e.event.type}`);
});
const token = gatewayToken(data);
const clients = openClients(data, token);
const consoleDir = join(import.meta.dirname, "../../web/dist");
if (!existsSync(join(consoleDir, "index.html"))) console.error("控制台还没构建：运行 pnpm build:web（pnpm gateway 会自动构建）");
// 推送：Web Push 一直开（没订阅就什么都不发）；ntfy 配了主题才发
const push = startPush(home, { data, subject: process.env.RETINUUM_PUSH_SUBJECT, ntfyUrl: process.env.RETINUUM_NTFY_URL, consoleUrl: process.env.RETINUUM_CONSOLE_URL, log: (s) => console.error(s) });
// APNs（手机 App 的通知）：配了 RETINUUM_APNS_* 才开；路由要排在 push.route 前面（它接管 /push/ 下其余的地址）
const apnsConfig = apnsConfigFromEnv();
const apns = apnsConfig && startApns(home, { ...apnsConfig, data, sign: push.sign, log: (s) => console.error(s) });
// 控制台的语音输入：有百炼的 key 就用百炼识别（模型可用 RETINUUM_ASR_MODEL 换）
const asr = process.env.DASHSCOPE_API_KEY ? bailianTranscriber(process.env.DASHSCOPE_API_KEY, process.env.RETINUUM_ASR_MODEL) : undefined;
const gw = await serveGateway(home, { token, port: Number(values.port), host: values.host, clients, devices, routes: [webhookRoute(data), openaiRoute(), a2aRoute(), pairRoute(data, clients), ...(apns ? [apns.route] : []), push.route, uploadRoute(data, { transcribe: asr }), staticRoute(consoleDir)] });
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
