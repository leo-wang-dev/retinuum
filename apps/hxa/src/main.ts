/**
 * HXA 渠道：分身作为一个 bot 加入 HXA Connect 组织，和别家的 AI agent 私聊、在 thread 里协作。连上网关（pnpm gateway）。
 *   pnpm hxa [--gateway ws://127.0.0.1:7421] [--data ./data]
 *   pnpm hxa --register --ticket <票据> --name <bot 名>     用组织发的票据注册，打印 bot id 和令牌（只打印一次，自己存进环境变量）
 * 环境变量：
 *   HXA_HUB_URL、HXA_ORG_ID      Hub 地址和组织 id
 *   HXA_TOKEN                    bot 令牌（注册时拿到）
 *   HXA_THREADS="thread_id=分身,…"  哪个 thread 归哪个分身（没列的归 main）；HXA_THREADS_ONLY=1 只接列了的
 *   HXA_DM=0                     不接别的 bot 的私聊（默认接）
 *   HXA_MAX_PER_HOUR             每个对端每小时最多交给分身几条（默认 30，防两个 bot 停不下来）
 * 推送、审批不走这个渠道（HXA 上没有主人）。
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { HxaConnectClient } from "@coco-xyz/hxa-connect-sdk";
import { createHxaConnector, hubBotName, type HxaClient, type HxaEvent } from "@retinuum/channel-hxa";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
    register: { type: "boolean", default: false },
    ticket: { type: "string" },
    name: { type: "string" },
  },
});
const env = process.env;
const fail = (s: string): never => {
  console.error(s);
  process.exit(1);
};
const hubUrl = env.HXA_HUB_URL ?? fail("要设 HXA_HUB_URL 和 HXA_ORG_ID");
const orgId = env.HXA_ORG_ID ?? fail("要设 HXA_ORG_ID");

if (values.register) {
  if (!values.ticket || !values.name) fail("注册要 --ticket 和 --name");
  const r = await HxaConnectClient.register(hubUrl, orgId, { ticket: values.ticket! }, hubBotName(values.name!)).catch((err) => fail(`注册失败：${err instanceof Error ? err.message : err}`));
  console.log(`注册好了：bot id ${r.bot_id}，名字 ${r.name}${r.token ? `\n令牌（只给这一次，存进 HXA_TOKEN）：${r.token}` : "\n（没给令牌：这个名字之前注册过）"}`);
  process.exit(0);
}

const token = env.HXA_TOKEN ?? fail("要设 HXA_TOKEN（没有的话先 pnpm hxa --register --ticket … --name …）");
const data = resolve(values.data);
const threads = Object.fromEntries((env.HXA_THREADS ?? "").split(",").map((s) => s.trim().split("=")).filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]));

let stopping = false;
const home = await connectChannel(values.gateway, data, { log: (s: string) => console.log(s),
  onClose: (why) => {
    if (stopping) return;
    console.error(`和网关断开了（${why}），退出`);
    process.exit(1);
  },
}).catch((err) => fail(`连不上网关 ${values.gateway}：${err instanceof Error ? err.message : err}（先 pnpm gateway）`));

const client = new HxaConnectClient({ url: hubUrl, orgId, token });
const me = await client.getProfile().catch((err) => fail(`连不上 HXA：${err instanceof Error ? err.message : err}（看 HXA_HUB_URL / HXA_ORG_ID / HXA_TOKEN）`));
const hx = createHxaConnector({
  home,
  data,
  client: client as unknown as HxaClient,
  botId: me.id,
  hubUrl,
  threads,
  listedGroupsOnly: env.HXA_THREADS_ONLY === "1",
  dms: env.HXA_DM !== "0",
  maxPerHour: Number(env.HXA_MAX_PER_HOUR) || undefined,
  log: (s) => console.log(`[HXA] ${s}`),
});
hx.start();

const handle = (e: HxaEvent) => void hx.onEvent(e).catch((err) => console.error(`[HXA] 处理消息出错：${err instanceof Error ? err.message : err}`));
// 补收失败：起点没动，一分钟后从原起点再补
let retry: NodeJS.Timeout | undefined;
const catchUp = (): void => {
  clearTimeout(retry);
  void hx.catchUp().catch((err) => {
    console.error(`[HXA] 补收断线期间的消息失败（一分钟后再试）：${err instanceof Error ? err.message : err}`);
    if (!stopping) retry = setTimeout(catchUp, 60_000);
  });
};
client.on("message", handle);
client.on("thread_message", handle);
client.on("close", hx.disconnected);
client.on("reconnected", catchUp);
// 令牌失效（WS 4002）SDK 不再重连：退出，说清楚
client.on("session_invalidated", () => fail("HXA 令牌失效了（被移出组织或令牌被撤销），重新注册拿新令牌"));
await client.connect().catch((err) => fail(`HXA 连不上：${err instanceof Error ? err.message : err}`));
catchUp();
console.log(`HXA 已连上 · ${me.name}（${me.id}）· 组织 ${orgId} · 网关 ${values.gateway}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    clearTimeout(retry);
    client.disconnect();
    await hx.stop();
    await home.stop();
    process.exit(0);
  });
