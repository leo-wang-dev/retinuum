/**
 * 二元空间渠道：长轮询收消息，连上网关（pnpm gateway）。
 *   pnpm e2s [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 和 e2s-link 互斥：同一个 bot 上两个一起跑，消息会被随机吞掉（两边各自累计 ACK 同一个事件队列）。先 pm2 stop e2s-link。
 * 环境变量：
 *   E2S_BASE_URL               二元空间站点根地址（如 https://dev.ai-industry.com）
 *   E2S_BOT_TOKEN              bot 令牌（bf_… 用户 bot；app_… 应用 bot 只能私聊）
 *   E2S_OWNER_UID              主人的 uid（没设时给 bot 发私聊，它会告诉你）
 *   E2S_BOT_UID                本 bot 的 uid（默认从接口取；取不到时 @ 判断放宽、认不出自己的消息）
 *   E2S_GROUPS="2.群id=分身,…"  哪个频道归哪个分身（会话 id 是 <频道类型>.<频道 id>）；E2S_GROUPS_ONLY=1 只接列了的
 *   E2S_ALLOW_VISITORS=1       接陌生人私聊（默认只回一句只服务主人）
 *   E2S_PUSH=0                 定时任务结果、提醒、审批不推这个渠道（同时开几个渠道时只让一个推）
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createE2sApi, createE2sConnector } from "@retinuum/channel-e2s";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const env = process.env;
const fail = (s: string): never => {
  console.error(s);
  process.exit(1);
};
if (!env.E2S_BASE_URL || !env.E2S_BOT_TOKEN) fail("要设 E2S_BASE_URL 和 E2S_BOT_TOKEN");
const data = resolve(values.data);
const groups = Object.fromEntries((env.E2S_GROUPS ?? "").split(",").map((s) => s.trim().split("=")).filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]));

const controller = new AbortController();
let stopping = false;
const home = await connectChannel(values.gateway, data, { log: (s: string) => console.log(s),
  onClose: (why) => {
    if (stopping) return;
    console.error(`和网关断开了（${why}），退出`);
    process.exit(1);
  },
}).catch((err) => fail(`连不上网关 ${values.gateway}：${err instanceof Error ? err.message : err}（先 pnpm gateway）`));

const api = createE2sApi({ baseUrl: env.E2S_BASE_URL!, token: env.E2S_BOT_TOKEN! });
const botUid = env.E2S_BOT_UID || (await api.self());
if (!botUid) console.warn("[二元空间] 拿不到本 bot 的 uid：群里有人被 @ 就算 @ 了自己，也认不出自己发的消息（可设 E2S_BOT_UID）");
const c = createE2sConnector({
  home,
  data,
  api,
  botUid,
  ownerUid: env.E2S_OWNER_UID,
  groups,
  listedGroupsOnly: env.E2S_GROUPS_ONLY === "1",
  allowVisitors: env.E2S_ALLOW_VISITORS === "1",
  push: env.E2S_PUSH !== "0",
  log: (s) => console.log(`[二元空间] ${s}`),
});
c.start();
console.log(`二元空间已连上 · bot ${botUid || "（uid 未知）"} · 主人 ${env.E2S_OWNER_UID ?? "（没设，私聊 bot 看提示）"} · 网关 ${values.gateway}`);
console.log("[二元空间] 提醒：同一个 bot 不要同时跑 e2s-link，消息会被随机吞掉");
const running = c.run(controller.signal);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    controller.abort();
    await running;
    await c.stop();
    await home.stop();
    process.exit(0);
  });
