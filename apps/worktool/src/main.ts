/**
 * 企微真号渠道：一个真人企微号坐在很多群里，经 WorkTool（安卓 RPA）或星云（iPad 协议云设备）收发。连上网关（pnpm gateway）。
 *   pnpm worktool [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 只接群（私聊这一期不回）；推送、审批不走这个渠道（走飞书等）。
 *
 * 二选一的传输：
 *   星云（设了 XINGYUN_INSTANCE 就走它）：
 *     XINGYUN_INSTANCE、XINGYUN_API_KEY   实例 instance_guid 和接口密钥
 *     XINGYUN_CALLBACK_SECRET             控制台「实例与回调」的回调密钥 whsec_…（必填：回调要验签）
 *     XINGYUN_API                         默认 https://api.xingyapi.com
 *     控制台回调地址填 <公网 https 基址>/xingyun/callback（反向代理到本机端口）
 *   WorkTool：
 *     WORKTOOL_ROBOT_ID                   机器人 id
 *     WORKTOOL_CALLBACK_SECRET            回调路径里的密钥（必填：WorkTool 云不签名，只能靠路径密钥）
 *     WORKTOOL_API                        默认 https://api.worktool.ymdyes.cn/wework/sendRawMessage
 *     WORKTOOL_PUBLIC_BASE                设了就在启动时向 WorkTool 云登记回调地址 <基址>/worktool/callback/<密钥>
 * 共用：
 *   WORKTOOL_ROBOT_NAME        本号在群里的昵称（认「@昵称」；WorkTool 必填，它的 atMe 字段不可靠）
 *   WORKTOOL_OWNER_ID          主人的企微 userId（只有星云能认；主人在群里说的话算主人的话）
 *   WORKTOOL_GROUPS="群id=分身,…"  哪个群归哪个分身；WORKTOOL_GROUPS_ONLY=1 只接列了的群
 *   WORKTOOL_SMART_GROUPS="群id,…" 这些群里每条消息都交给分身，由它决定回不回
 *   WORKTOOL_PORT（默认 8799）、WORKTOOL_HOST（默认 127.0.0.1）  本机回调服务
 * 群 id：星云是 roomId，WorkTool 是群名的哈希；群里第一次有人说话时日志里会打出来。
 */
import { createServer } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { callbackListener, createGroupConnector, createWorkTool, createXingyun, type GroupMessage, type GroupSender } from "@retinuum/channel-worktool";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const env = process.env;
const data = resolve(values.data);
const fail = (s: string): never => {
  console.error(s);
  process.exit(1);
};
const list = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const groups = Object.fromEntries(list(env.WORKTOOL_GROUPS).map((s) => s.split("=")).filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]));
const log = (s: string) => console.log(`[企微群] ${s}`);
const xingyun = !!env.XINGYUN_INSTANCE;
if (xingyun && (!env.XINGYUN_API_KEY || !env.XINGYUN_CALLBACK_SECRET)) fail("星云要设 XINGYUN_INSTANCE、XINGYUN_API_KEY、XINGYUN_CALLBACK_SECRET");
if (!xingyun && (!env.WORKTOOL_ROBOT_ID || !env.WORKTOOL_CALLBACK_SECRET || !env.WORKTOOL_ROBOT_NAME)) fail("WorkTool 要设 WORKTOOL_ROBOT_ID、WORKTOOL_CALLBACK_SECRET、WORKTOOL_ROBOT_NAME（或者用星云：XINGYUN_INSTANCE…）");

let stopping = false;
const home = await connectChannel(values.gateway, data, { log: (s: string) => console.log(s),
  onClose: (why) => {
    if (stopping) return;
    console.error(`和网关断开了（${why}），退出`);
    process.exit(1);
  },
}).catch((err) => fail(`连不上网关 ${values.gateway}：${err instanceof Error ? err.message : err}（先 pnpm gateway）`));

const known = new Set<string>();
let gc: ReturnType<typeof createGroupConnector> | undefined;
const onMessage = (m: GroupMessage) => {
  if (!known.has(m.conversation)) {
    known.add(m.conversation);
    log(`群 ${m.conversation}${groups[m.conversation] ? ` → ${groups[m.conversation]}` : ""}`);
  }
  gc?.accept(m);
};

let sender: GroupSender;
let routes: Parameters<typeof callbackListener>[0];
let stopTransport = () => {};
if (xingyun) {
  const xy = createXingyun({ apiKey: env.XINGYUN_API_KEY!, instance: env.XINGYUN_INSTANCE!, callbackSecret: env.XINGYUN_CALLBACK_SECRET!, base: env.XINGYUN_API, robotName: env.WORKTOOL_ROBOT_NAME, data, onMessage, log });
  sender = xy.sender;
  routes = { xingyun: { onRequest: xy.onCallback, checkHeaders: xy.checkHeaders } };
  stopTransport = xy.stop;
  gc = start();
  const me = await xy.start().catch((err) => fail(`星云连不上：${err instanceof Error ? err.message : err}（看 XINGYUN_INSTANCE / XINGYUN_API_KEY，账号要扫码登录）`));
  log(`星云已连上 · 本号 ${me.name}（${me.id}）`);
} else {
  const api = env.WORKTOOL_API || "https://api.worktool.ymdyes.cn/wework/sendRawMessage";
  const wt = createWorkTool({ api, robotId: env.WORKTOOL_ROBOT_ID!, robotName: env.WORKTOOL_ROBOT_NAME, data });
  sender = wt.sender;
  routes = { worktool: { secret: env.WORKTOOL_CALLBACK_SECRET!, onBody: (b) => { const m = wt.parse(b as object); if (m) onMessage(m); } } };
  gc = start();
  if (env.WORKTOOL_PUBLIC_BASE) {
    const callbackUrl = `${env.WORKTOOL_PUBLIC_BASE.replace(/\/+$/, "")}/worktool/callback/${encodeURIComponent(env.WORKTOOL_CALLBACK_SECRET!)}`;
    const r = await fetch(`${new URL(api).origin}/robot/robotInfo/update?robotId=${encodeURIComponent(env.WORKTOOL_ROBOT_ID!)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ openCallback: 1, replyAll: "1", callbackUrl }),
      signal: AbortSignal.timeout(10_000),
    }).catch((err) => err as Error);
    log(r instanceof Error ? `登记回调地址失败：${r.message}` : `已向 WorkTool 登记回调地址（HTTP ${r.status}）`);
  }
}

function start() {
  const c = createGroupConnector({
    home,
    data,
    sender,
    ownerId: xingyun ? env.WORKTOOL_OWNER_ID : undefined, // WorkTool 只有昵称，可冒充，不认主人
    groups,
    listedGroupsOnly: env.WORKTOOL_GROUPS_ONLY === "1",
    smartGroups: list(env.WORKTOOL_SMART_GROUPS),
    log,
  });
  c.start();
  return c;
}

const host = env.WORKTOOL_HOST || "127.0.0.1";
const port = Number(env.WORKTOOL_PORT) || 8799;
const server = createServer(callbackListener(routes));
await new Promise<void>((r, j) => server.once("error", j).listen(port, host, r)).catch((err) => fail(`回调端口 ${host}:${port} 开不了：${err.message}`));
log(`回调服务 ${host}:${port}（${xingyun ? "/xingyun/callback" : "/worktool/callback/<密钥>"}）· 网关 ${values.gateway}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    server.close();
    stopTransport();
    await gc?.stop();
    await home.stop();
    process.exit(0);
  });
