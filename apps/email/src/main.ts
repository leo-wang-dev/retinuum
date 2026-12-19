/**
 * 邮箱渠道：连上网关（pnpm gateway），收助理邮箱里的信投进去、回复用 SMTP 发回。
 *   pnpm email [--gateway ws://127.0.0.1:7421] [--data ./data]
 * 环境变量（密码只放环境变量，不写进文件）：
 *   EMAIL_ADDRESS                     助理自己的邮箱（建议专门开一个，别用主人的个人邮箱）
 *   EMAIL_PASSWORD                    邮箱密码或授权码（QQ/163/Gmail 要在邮箱设置里开 IMAP/SMTP、生成授权码）
 *   EMAIL_IMAP_HOST、EMAIL_SMTP_HOST  收信、发信服务器；端口 EMAIL_IMAP_PORT（默认 993）、EMAIL_SMTP_PORT（默认 465）
 *   EMAIL_USER                        登录名（默认就是 EMAIL_ADDRESS）
 *   EMAIL_OWNER                       主人的邮箱：发件人是它、且 DKIM 签名验过的信才算主人说的
 *   EMAIL_ALLOW_FROM="a@x.com,b@y.com"  还接谁的信（各自一条访客线，按外部内容）；别人的信不回
 *   EMAIL_FROM_NAME                   发信人显示的名字
 *   EMAIL_POLL_SECONDS                多久收一次信，默认 30
 *   EMAIL_PUSH=0                      定时任务结果、提醒、审批不发邮件（同时开几个渠道时只让一个推）
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { createEmailConnector, imapMailbox } from "@retinuum/channel-email";
import { connectChannel } from "@retinuum/home";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.RETINUUM_GATEWAY ?? "ws://127.0.0.1:7421" },
    data: { type: "string", default: "./data" },
  },
});
const env = process.env;
const address = env.EMAIL_ADDRESS;
const pass = env.EMAIL_PASSWORD;
const owner = env.EMAIL_OWNER;
if (!address || !pass || !env.EMAIL_IMAP_HOST || !env.EMAIL_SMTP_HOST || !owner) {
  console.error("要设 EMAIL_ADDRESS、EMAIL_PASSWORD、EMAIL_IMAP_HOST、EMAIL_SMTP_HOST、EMAIL_OWNER");
  process.exit(1);
}
const user = env.EMAIL_USER ?? address;
const smtpPort = Number(env.EMAIL_SMTP_PORT ?? 465);

const smtp = nodemailer.createTransport({ host: env.EMAIL_SMTP_HOST, port: smtpPort, secure: smtpPort === 465, auth: { user, pass } });
// 凭证不对在这一步就失败，说清楚再退出
await smtp.verify().catch((err: Error) => {
  console.error(`连不上发信服务器：${err.message}（看 EMAIL_SMTP_HOST / EMAIL_PASSWORD，邮箱设置里要开 SMTP）`);
  process.exit(1);
});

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

const log = (s: string) => console.log(`[邮箱] ${s}`);
const mailbox = imapMailbox(() => new ImapFlow({ host: env.EMAIL_IMAP_HOST!, port: Number(env.EMAIL_IMAP_PORT ?? 993), secure: true, auth: { user, pass }, logger: false }), log);
await mailbox.open().catch((err: Error) => {
  console.error(`连不上收信服务器：${err.message}（看 EMAIL_IMAP_HOST / EMAIL_PASSWORD，邮箱设置里要开 IMAP）`);
  process.exit(1);
});

const email = createEmailConnector({
  home,
  data: resolve(values.data),
  push: env.EMAIL_PUSH !== "0",
  mailbox,
  smtp,
  address,
  fromName: env.EMAIL_FROM_NAME,
  ownerEmail: owner,
  allowFrom: (env.EMAIL_ALLOW_FROM ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  log,
});
email.start(Number(env.EMAIL_POLL_SECONDS ?? 30) * 1000);
console.log(`邮箱已连上 · ${address} · 网关 ${values.gateway} · 主人 ${owner}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stopping = true;
    await email.stop();
    await home.stop();
    smtp.close();
    process.exit(0);
  });
