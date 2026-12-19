/**
 * 个人微信渠道（腾讯 iLink 机器人，ClawBot）：连上网关（pnpm gateway），把微信私聊投进去、回复发回微信。
 *   pnpm wechat login [--data ./data]       扫码登录（扫码的人就是主人），凭证存到 <data>/channels/wechat/session.json（0600）
 *   pnpm wechat [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 环境变量：
 *   WECHAT_ALLOW_VISITORS=1   接别人的私聊（默认只回一句只服务主人）
 *   WECHAT_PUSH=0             定时任务结果、提醒、审批不推这个渠道（同时开几个渠道时只让一个推）
 * 只有私聊；平台每收到对方一条消息只放行约 10 条回复，主动推送要等主人说过话才发得出去（见 docs/block8-channels/wechat.md）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createWechatApi, createWechatConnector, loadSession, pollUpdates, qrLogin, saveSession } from "@retinuum/channel-wechat";
import { connectChannel } from "@retinuum/home";
import qrcode from "qrcode-terminal";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const data = resolve(values.data);

if (positionals[0] === "login") {
  const s = await qrLogin({
    onQr: (content) => {
      if (content.startsWith("data:image/")) {
        mkdirSync(join(data, "channels"), { recursive: true });
        const file = join(data, "channels", "wechat-qr.png");
        writeFileSync(file, Buffer.from(content.split(",")[1] ?? "", "base64"));
        console.log(`用微信扫这张图：${file}`);
      } else {
        qrcode.generate(content, { small: true }, (qr) => console.log(qr));
        console.log(`用微信扫上面的二维码（扫不了就在手机微信里打开：${content}）`);
      }
    },
    onStatus: (s) => console.log(s),
  }).catch((err) => {
    console.error(`登录没成功：${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
  saveSession(data, s);
  console.log(`登录好了。主人是扫码的微信（${s.userId}）。现在 pnpm wechat --data ${values.data}`);
  process.exit(0);
}

const session = loadSession(data);
if (!session) {
  console.error(`还没登录：先 pnpm wechat login --data ${values.data}`);
  process.exit(1);
}

// 和网关断开就退出：交给守护进程重启（自己要停时不算）
let stopping = false;
const home = await connectChannel(values.gateway, data, { log: (s: string) => console.log(s),
  onClose: (why) => {
    if (stopping) return;
    console.error(`和网关断开了（${why}），退出`);
    process.exit(1);
  },
}).catch((err) => {
  console.error(`连不上网关 ${values.gateway}：${err instanceof Error ? err.message : err}（先 pnpm gateway）`);
  process.exit(1);
});
const api = createWechatApi({ token: session.token, baseUrl: session.baseUrl });
const log = (s: string) => console.log(`[微信] ${s}`);
const wc = createWechatConnector({
  home,
  data,
  api,
  ownerId: session.userId,
  allowVisitors: process.env.WECHAT_ALLOW_VISITORS === "1",
  push: process.env.WECHAT_PUSH !== "0",
  log,
});
wc.start();
await api.notifyStart().catch((err) => log(`notifystart 没成功：${err instanceof Error ? err.message : err}`));
console.log(`微信已连上 · 网关 ${values.gateway} · 主人 ${session.userId}`);

const ctl = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    stopping = true;
    ctl.abort();
  });
await pollUpdates({ api, data, onMessage: wc.onMessage, signal: ctl.signal, log });
await api.notifyStop().catch(() => {});
await wc.stop();
await home.stop();
process.exit(0);
