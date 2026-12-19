/**
 * 钉钉渠道：连上网关（pnpm gateway），用 Stream 模式收钉钉机器人消息（不要公网 IP），回复发回钉钉。
 *   pnpm dingtalk [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 环境变量：
 *   DINGTALK_CLIENT_ID、DINGTALK_CLIENT_SECRET  钉钉企业内部应用的 Client ID（原 AppKey）和 Client Secret
 *   DINGTALK_ROBOT_CODE                        机器人的 RobotCode（默认和 Client ID 一样，企业内部应用的机器人通常就是）
 *   DINGTALK_OWNER_STAFF_ID                    主人的 userid（没设时给机器人发私聊，它会告诉你）
 *   DINGTALK_GROUPS="cidA==travel,cidB==main"  哪个群（conversationId 原样）归哪个分身（没列的归 main）
 *   DINGTALK_GROUPS_ONLY=1                     只接 DINGTALK_GROUPS 里列了的群
 *   DINGTALK_ALLOW_VISITORS=1                  接别人的私聊（默认只回一句只服务主人）
 *   DINGTALK_PUSH=0                            定时任务结果、提醒、审批不推这个渠道（同时开几个渠道时只让一个推）
 * 应用要：添加机器人能力、消息接收模式选 Stream 模式；权限「企业内机器人发送消息」（qyapi_robot_sendmsg）、
 * 下载机器人收到的文件（机器人 messageFiles 下载）；应用发布后把机器人拉进群。
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createDingTalkApi, createDingTalkConnector, parseGroups, startStream } from "@retinuum/channel-dingtalk";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const clientId = process.env.DINGTALK_CLIENT_ID;
const clientSecret = process.env.DINGTALK_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error("要设 DINGTALK_CLIENT_ID 和 DINGTALK_CLIENT_SECRET");
  process.exit(1);
}

// 和网关断开就退出：交给守护进程重启（自己要停时不算）。钉钉那头断了 Stream 客户端自己重连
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
const api = createDingTalkApi({ clientId, clientSecret, robotCode: process.env.DINGTALK_ROBOT_CODE ?? clientId });
// 凭证不对：在这一步就失败，说清楚再退出
await api.checkAuth().catch((err) => {
  console.error(`连不上钉钉：${err instanceof Error ? err.message : err}（看 DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET）`);
  process.exit(1);
});
const log = (s: string) => console.log(`[钉钉] ${s}`);
const dt = createDingTalkConnector({
  home,
  data: resolve(values.data),
  api,
  ownerStaffId: process.env.DINGTALK_OWNER_STAFF_ID,
  groups: parseGroups(process.env.DINGTALK_GROUPS ?? ""),
  listedGroupsOnly: process.env.DINGTALK_GROUPS_ONLY === "1",
  allowVisitors: process.env.DINGTALK_ALLOW_VISITORS === "1",
  push: process.env.DINGTALK_PUSH !== "0",
  log,
});
void dt.start(); // 上次没交给网关的消息先再投一遍
const stream = startStream({ clientId, clientSecret, onMessage: dt.onMessage, log });
console.log(`钉钉连接中 · 网关 ${values.gateway} · 主人 ${process.env.DINGTALK_OWNER_STAFF_ID ?? "（没设，私聊机器人看提示）"}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    stream.stop();
    await dt.stop();
    await home.stop();
    process.exit(0);
  });
