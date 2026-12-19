/**
 * 飞书渠道：连上网关（pnpm gateway），把飞书的消息投进去、回复发回飞书。
 *   pnpm feishu [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 环境变量：
 *   FEISHU_APP_ID、FEISHU_APP_SECRET   飞书自建应用（开机器人能力，事件和回调都用长连接）
 *   FEISHU_OWNER_OPEN_ID               主人的 open_id（每个应用不同；没设时给机器人发私聊，它会告诉你）
 *   FEISHU_GROUPS="oc_xxx=travel,oc_yyy=main"  哪个群归哪个分身（没列的归 main）
 *   FEISHU_GROUPS_ONLY=1               只接 FEISHU_GROUPS 里列了的群（默认任何把机器人拉进去的群都接）
 *   FEISHU_ALLOW_VISITORS=1            接陌生人私聊（默认只回一句只服务主人）
 *   FEISHU_PUSH=0                      定时任务结果、提醒、审批不推这个渠道（同时开几个渠道时只让一个推）
 *   FEISHU_DOMAIN                      Lark 国际版用 https://open.larksuite.com
 * 应用要的权限：接收和发送消息（im:message、im:message:send_as_bot）、读消息（im:message:readonly，取引用和新卡片），
 * 可选通讯录读权限（显示群成员名字）；事件订阅 im.message.receive_v1，回调订阅 card.action.trigger（审批卡按钮）。
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import * as lark from "@larksuiteoapi/node-sdk";
import { createFeishuApi, createFeishuConnector, type FeishuCardAction, type FeishuReceiveEvent } from "@retinuum/channel-feishu";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const appId = process.env.FEISHU_APP_ID;
const appSecret = process.env.FEISHU_APP_SECRET;
if (!appId || !appSecret) {
  console.error("要设 FEISHU_APP_ID 和 FEISHU_APP_SECRET");
  process.exit(1);
}
const domain = process.env.FEISHU_DOMAIN ?? "https://open.feishu.cn";
const groups = Object.fromEntries(
  (process.env.FEISHU_GROUPS ?? "")
    .split(",")
    .map((s) => s.trim().split("="))
    .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]),
);

// 和网关断开就退出：交给守护进程重启，不留一个收了消息却投不进去的连接器（自己要停时不算）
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
const api = createFeishuApi({ appId, appSecret, domain });
// 凭证不对、没开机器人能力：在这一步就会失败，说清楚原因再退出
const bot = await api.botInfo().catch((err) => {
  console.error(`连不上飞书：${err instanceof Error ? err.message : err}（看 FEISHU_APP_ID / FEISHU_APP_SECRET，应用要开机器人能力）`);
  process.exit(1);
});
const fs = createFeishuConnector({
  home,
  data: resolve(values.data),
  listedGroupsOnly: process.env.FEISHU_GROUPS_ONLY === "1",
  push: process.env.FEISHU_PUSH !== "0",
  api,
  appId,
  botOpenId: bot.openId,
  ownerOpenId: process.env.FEISHU_OWNER_OPEN_ID,
  groups,
  allowVisitors: process.env.FEISHU_ALLOW_VISITORS === "1",
  log: (s) => console.log(`[飞书] ${s}`),
});
void fs.start(); // 上次没交给网关的消息先再投一遍

const dispatcher = new lark.EventDispatcher({}).register({
  // 3 秒内要回应，否则飞书重推：不等处理完（重推的同一条按 message_id 去重）
  "im.message.receive_v1": async (data: unknown) => {
    void fs.onMessage(data as FeishuReceiveEvent).catch((err) => console.error(`[飞书] 处理消息出错：${err instanceof Error ? err.message : err}`));
  },
  "card.action.trigger": async (data: unknown) => fs.onCardAction(data as FeishuCardAction),
} as Record<string, (data: unknown) => Promise<unknown>>);
const ws = new lark.WSClient({ appId, appSecret, domain, loggerLevel: lark.LoggerLevel.warn, autoReconnect: true });
await ws.start({ eventDispatcher: dispatcher });
console.log(`飞书已连上 · 机器人 ${bot.name} · 网关 ${values.gateway} · 主人 ${process.env.FEISHU_OWNER_OPEN_ID ?? "（没设，私聊机器人看提示）"}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    await fs.stop();
    await home.stop();
    process.exit(0);
  });
