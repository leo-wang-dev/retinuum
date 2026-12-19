# 二元空间渠道（e2s）

## 是什么

二元空间（EryuanSpace）是自家的 IM（Leo：「企业的飞书」）。Bot API v1：**服务端 hold 的 HTTP 长轮询**收事件（`POST /v1/bot/events`，排他游标，最多 hold 30 秒），**累计 ACK**（`/events/ack {up_to}`：up_to 及以前全删），`/sendMessage` 发，`/typing` 输入中。令牌 `bf_…` 是用户 bot，`app_…` 是应用 bot（只能私聊）。

代码：`packages/channel-e2s`（`api.ts` 接口，`connector.ts` 轮询 → 公共渠道层），`apps/e2s`（`pnpm e2s`）。

## 和 e2s-link 互斥

e2s-link 守护进程消费**同一个 bot 的同一个事件队列**，两边各自累计 ACK。同一个 bot 上两个一起跑，消息会被随机吞掉（谁先拉到算谁的，另一个 ACK 时还把它删了）。用这个渠道前先 `pm2 stop e2s-link`；启动时也会提醒。YOS 的 `plugins/external-channel/` 是引擎给自己连接器用的本地接口，不是渠道，没搬。

## 往哪条线

- channel_type 1 是私聊：主人（`E2S_OWNER_UID`）→ main 的主人私聊；别人默认回一句只服务主人，`E2S_ALLOW_VISITORS=1` 时进访客线。
- 其余（2 群、3 客服、4 社区、5 话题、6 资讯）都**当群**：那些地方的回复不止一个人看得到。YOS 只把 2 当群，其余当私聊，主人在话题里说话会进主人私聊线，回复却发在公开话题里。
- 群里只在被 @ 时回：点名本 bot 的 uid、@所有人、@所有 AI 都算。
- 会话 id 写成 `<channel_type>.<channel_id>`，回复时知道发到哪种频道。
- 推送、提醒、审批默认走这里（主人私聊），`E2S_PUSH=0` 关掉；审批回 `y 3` / `a 3` / `n 3`。
- 收到要处理的消息时发「输入中」。

## YOS 的坑 → 测试

| YOS 踩过的 | 这里 | 测试 |
|---|---|---|
| 第一个私聊的人自动成了主人（飞书 302dfb6 修过，e2s 没修） | 只认 `E2S_OWNER_UID`；没设时告诉对方怎么设 | 有 |
| 发送一次抖动整条回复就丢（9ebf7c3，燕麦事故） | 只在请求肯定没被收下时退避重试（最多 3 次）：503 和连不上（请求没发出去）；502/504/连接重置/超时不重试（可能已经发出去，和飞书同一条规矩），4xx 不重试。YOS 连超时、所有网络错误都重试，可能发两遍 | 有 |
| 雪花 id 超出安全整数，同一毫秒两条被舍入成一个 | 按原文取成字符串 | 有 |
| 自己发的消息 | from_uid 是本 bot 就不处理；拿不到 uid 时认不出（启动时提醒，可设 `E2S_BOT_UID`） | 有 |
| ACK 丢了、重推 | 游标落盘，交给 Home（落盘、按消息 id 去重）之后才 ACK；重启从游标接着拉，重复的不再回。交不进去的那条不 ACK 过去，下一轮重来 | 有 |
| 拿不到自身 uid 时群里装死 | 沿用 YOS 的取舍：有人被点名就算 @ 了自己 | 有 |
| payload 是 JSON 字符串（老网关）、富文本 | 都认 | 有 |

测试：`e2s.test.ts` 14 条（真的 Home + 假模型 + 假接口；接口本身用假 fetch）。

## 怎么配

```
pm2 stop e2s-link     # 同一个 bot 上不能同时跑
E2S_BASE_URL=https://… E2S_BOT_TOKEN=bf_… E2S_OWNER_UID=<主人 uid> pnpm e2s --data ./data
```

可选：`E2S_BOT_UID`、`E2S_GROUPS="2.群id=分身,…"`、`E2S_GROUPS_ONLY=1`、`E2S_ALLOW_VISITORS=1`、`E2S_PUSH=0`。不知道自己的 uid：先不设 `E2S_OWNER_UID`，给 bot 发私聊，它会告诉你。令牌只放环境变量。

## 发文件（12-19）

照 YOS `e2s-bot-api.mjs` 的 `uploadFile` / `sendFile`（边界同 e2s-link 0.8.0）：

- ≤20MiB：`POST /v1/bot/file/upload?type=chat`（multipart，带令牌），回 `{url, name, size}`；没给 url 或 HTTP 出错就抛。
- 更大（send_file 上限 30MB，所以是 20–30MB 这一段）：`GET /v1/bot/upload/presigned?filename&fileSize` 拿 `uploadUrl` / `downloadUrl`，按给的 content-type（和 content-disposition）PUT 上去，**不带令牌**（预签名地址是对象存储的）。
- 再发 `sendMessage` payload `{type: 8, url, name, size}`，频道和回复文字一样（会话 id 里的 channel_type）；`to` 为 owner 时发主人私聊（channel_type 1）。
- 上传超时 2 分钟。**不重试**：回复文字只在 503 / 连不上时重试，文件是上传 + 发送两步，哪步超时都可能已经发出去了。
- 测试：主人私聊 send_file → 文字之后文件发到同一个私聊；接口层小文件 multipart、21MB 走预签名 PUT、上传失败什么都不发。变异：20MB 分界、私聊路由，都能抓到。

## 没做的（为什么）

- **收附件**：YOS 也没有下载链路；文件消息给占位「[文件 名字（还不能下载）]」。
- **撤回**：没有工具要用；YOS 的撤回接口在 `lib/e2s/e2s-bot-api.mjs` 可参考。
- **群白名单的成员名单、主人绕过 @**：用公共层的 `E2S_GROUPS_ONLY`；主人在群里也要 @。
- **主人跨渠道上下文、额度告知、记忆召回**：YOS 平台的东西。
- 没在真二元空间上跑过，等 Leo 统一测。

## 评审意见和处理（12-19）

| 问题 | 处理 | 测试 |
|---|---|---|
| 交给 Home 出错的消息照样推游标、ACK，消息丢了（和上面「处理完再 ACK」矛盾） | 停在失败的那条前面：游标、ACK 只到它之前，后面的这一轮不处理；下一轮从它重来。同一条连着失败 3 次记日志跳过，坏消息堵不死队列 | 有（失败两次后成功、后面的跟着走；毒消息 3 次后跳过） |
| 502、504 也重试，可能发两遍 | 只重试 503 和连不上 / 域名解析不了（请求肯定没被收下）；502、504、连接重置、超时都不重试 | 有（503、拒连重试；400/502/504/重置不重试） |
| 没带 `channel_type` 时当私聊 | 丢掉记日志：猜错的话群里的话进私聊线，回复也按私聊类型发 | 有 |
