/**
 * 企微智能机器人渠道：连上网关（pnpm gateway），把企微的消息投进去、回复发回企微。
 *   pnpm wecom [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 环境变量：
 *   WECOM_BOT_ID、WECOM_BOT_SECRET   智能机器人的 Bot ID 和 Secret（管理后台创建机器人时选「长连接」/ API 模式）
 *   WECOM_OWNER_USERID               主人的 userid（机器人看到的那个；没设时给机器人发私聊，它会告诉你）
 *   WECOM_GROUPS="wrxxx=travel,wryyy=main"  哪个群归哪个分身（没列的归 main）
 *   WECOM_GROUPS_ONLY=1              只接 WECOM_GROUPS 里列了的群
 *   WECOM_ALLOW_VISITORS=1           接陌生人私聊（默认只回一句只服务主人）
 *   WECOM_PUSH=0                     定时任务结果、提醒、审批不推这个渠道（同时开几个渠道时只让一个推）
 *   WECOM_WS_URL                     长连接地址（默认 wss://openws.work.weixin.qq.com）
 * 主动推送要主人先给机器人发过一条私聊（企微的规定）。
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createWecomConnector, createWecomSocket } from "@retinuum/channel-wecom";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const botId = process.env.WECOM_BOT_ID;
const secret = process.env.WECOM_BOT_SECRET;
if (!botId || !secret) {
  console.error("要设 WECOM_BOT_ID 和 WECOM_BOT_SECRET");
  process.exit(1);
}
const groups = Object.fromEntries(
  (process.env.WECOM_GROUPS ?? "")
    .split(",")
    .map((s) => s.trim().split("="))
    .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]),
);
const log = (s: string) => console.log(`[企微] ${s}`);

// 和网关断开就退出：交给守护进程重启（自己要停时不算）
let stopping = false;
const home = await connectChannel(values.gateway, resolve(values.data), { log: (s: string) => console.log(s),
  onClose: (why) => {
    if (stopping) return;
    console.error(`和网关断开了（${why}），退出`);
    process.exit(1);
  },
}).catch((err) => {
  console.error(`连不上网关 ${values.gateway}：${err instanceof Error ? err.message : err}（先 pnpm gateway）`);
  process.exit(1);
});

let wc: ReturnType<typeof createWecomConnector> | undefined;
const socket = createWecomSocket({
  botId,
  secret,
  url: process.env.WECOM_WS_URL,
  log,
  onFrame: (f) => void wc?.onFrame(f).catch((err) => log(`处理消息出错：${err instanceof Error ? err.message : err}`)),
  // 连上（含每次重连上）才开始发：补发没发出去的回复和审批卡。连上之前发都会失败
  onReady: () => void wc?.start().catch((err) => log(`补发出错：${err instanceof Error ? err.message : err}`)),
  // 同一个机器人在别处连上了：两边来回挤没有意义，退出让人看日志（守护进程拉起来会把对方挤掉）
  onReplaced: () => {
    console.error("同一个企微机器人在别处连上了，这里退出");
    process.exit(1);
  },
});
wc = createWecomConnector({
  home,
  data: resolve(values.data),
  socket,
  botId,
  ownerUserId: process.env.WECOM_OWNER_USERID,
  groups,
  listedGroupsOnly: process.env.WECOM_GROUPS_ONLY === "1",
  allowVisitors: process.env.WECOM_ALLOW_VISITORS === "1",
  push: process.env.WECOM_PUSH !== "0",
  log,
});
// 凭证不对：订阅这一步就被拒，说清楚再退出
await socket.connect().catch((err) => {
  console.error(`连不上企微：${err instanceof Error ? err.message : err}（看 WECOM_BOT_ID / WECOM_BOT_SECRET）`);
  process.exit(1);
});
console.log(`企微已连上 · 机器人 ${botId} · 网关 ${values.gateway} · 主人 ${process.env.WECOM_OWNER_USERID ?? "（没设，私聊机器人看提示）"}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    await wc?.stop();
    socket.close();
    await home.stop();
    process.exit(0);
  });
