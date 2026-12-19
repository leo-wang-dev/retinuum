# 钉钉渠道（12-18）

照飞书的结构做：`packages/channel-dingtalk`（`parse.ts` 消息 → 文字和附件、`api.ts` 钉钉 REST、`stream.ts` Stream 长连接、`connector.ts` 薄胶水）+ `apps/dingtalk`（`pnpm dingtalk`，连网关）。往哪条线、回复给谁、推送、审批都在公共渠道层 `@retinuum/channel`，这里只管钉钉的收发。

## 搬了什么、没搬什么

对照 YOS `plugins/dingtalk-connector.mjs`（777 行）+ `lib/dingtalk/*`（433 行）重写，没照搬。丢掉的 YOS 专有部分：渠道健康观测、主线/插话/调度器认领、流式直播帧、资产归档和回源、工具面、策略门、画像/召回、收件箱上报、文件内容抽取（docx/pdf，模型自己读文件就行）、出站附件的 `[MEDIA:]` 写法（Retinuum 用 send_file 工具，见下面「发文件」）。

- **Stream 模式**：没用官方 `dingtalk-stream` SDK（MIT，但带 axios + debug；YOS 用它时还得关掉它的自动重连，自己包了 200 行重试和看门狗）。协议很小：`POST /v1.0/gateway/connections/open` 拿 endpoint + ticket → WebSocket；用的是 workspace 里已有的 `ws` 8.23.1（MIT、零依赖、无安装脚本），因为看门狗要 ping。
- **会话编号**：钉钉的 cid、msgId 是 base64（`cid…==`，带 `+ / =`），公共层只认 `[\w.@-]`，原样交进去会被全部丢掉。`encodeId` 可逆地转义（`@` + 两位十六进制），群是 `g.<cid>`，单聊是 `u.<userid>`（和 YOS 一样单聊按人回：机器人主动单聊只认 userid）。回复时解回原 id，重启后补发的回复也知道发到哪。
- **回复**：消息带的 sessionWebhook 没过期、可信 → 走它（不占主动发消息的额度）；没有 / 过期 / 钉钉明确拒绝 → 机器人 OpenAPI（群 `groupMessages/send`，单聊 `oToMessages/batchSend`）。网络错误、5xx 不换路重发（YOS 是任何错误都换路，会发两遍）。sessionWebhook 只记在内存里，重启后走 OpenAPI。
- **群里 @ 提问的人**（YOS 3095dbd）：webhook 和 OpenAPI 都带 atUserIds。
- **发给主人**：OpenAPI 单聊。batchSend 返回 200 但把人列进 `invalidStaffIdList` / `flowControlledStaffIdList` 也算没发出去。
- **markdown**：都发 markdown（`sampleMarkdown`），标题取第一行（通知栏、会话列表里显示的那行），4000 字一段。
- **入站**：文字、富文本（文字拼起来、图当附件）、图片、文件、视频、语音（钉钉自带的语音识别留作文字，音频也存）；引用（`text.repliedMsg`）单独给公共层按外部内容投；群里 @ 看 `isInAtList`，或 `atUsers` 里有机器人；机器人自己发的忽略；没有 msgId / conversationId 的不处理。
- **审批**：只有文字 `y 3` / `a 3` / `n 3`（公共层已有）。钉钉的互动卡片按钮要先在卡片平台建模板、拿 cardTemplateId，再走卡片回调——为一组按钮多一套平台配置，不值。
- **「在处理」提示**：没做。钉钉机器人没有「输入中」；有个表情回应接口（robot/emotion/reply），参数形式没在真机上确认过，先不做。

## 发文件（12-19）

`ChannelOutbound.sendFile`：先 `oapi.dingtalk.com/media/upload` 换 media_id（令牌放 query；40014/42001/88 刷新一次），再走机器人 OpenAPI——群 `groupMessages/send`、单聊和推给主人 `oToMessages/batchSend`。sessionWebhook 带不了文件，所以回复文字可能走 webhook、文件走 OpenAPI。

- png/jpg/jpeg/gif/bmp 按图片上传、发 `sampleImageMsg {photoURL: media_id}`（YOS 一样）；其余按文件上传、发 `sampleFile {mediaId, fileName, fileType: 扩展名}`。
- 上传每类最多 20MB：超了直接报错，不上传。钉钉文档列的文件格式是 doc/docx/xls/xlsx/ppt/pptx/pdf/zip/rar，其他格式（txt 等）这里不预先拦，钉钉拒了（errcode≠0）就报带文件名和错误码的错，公共层记日志。没真机验过哪些格式实际能发。
- 上传 120 秒超时。只有钉钉明确拒绝（errcode≠0、4xx 带 code、单聊把人列进 invalid/flowControlled）算 DingTalkError；5xx、读不出结果、网络错误是普通错误，不重发。
- 测试：api（图片发群、pdf 单聊、上传令牌刷新、拒绝 vs 读不出、单聊被限流、超 20MB 不上传）、connector（主人私聊 send_file、定时推送带文件）。

## YOS 的坑对照

| YOS 踩过的 | 这里 | 测试 |
|---|---|---|
| 不回执钉钉会重推；处理要等模型 | 收到就先回执再处理，看不懂的帧也回执 | stream: acks … before handling finishes |
| 拿 endpoint 503 / endpoint 为空 / 网络错 | 一直退避重试，不放弃 | stream: keeps retrying … |
| 钉钉给内网 endpoint（YOS stream client） | 再要一次，只有内网的才用 | stream: private-network endpoint |
| 连接静默断掉（YOS 看门狗） | 30 秒 ping，90 秒没动静断开重连 | stream: watchdog |
| 服务端 disconnect / ping | 断开重连 / 原样回 | stream: answers the server's ping … |
| sessionWebhook 防 SSRF（3095dbd） | 只信 https `*.dingtalk.com`、无账号密码、443 | api: only trusts…；connector: untrusted sessionWebhook |
| webhook 失败退 OpenAPI（YOS 任何错都退） | 只在钉钉明确拒绝时退；网络错误不重发 | connector: rejects falls back / network error does not resend；api: errcode vs 5xx |
| 群回复没人知道在回谁（3095dbd） | @ 提问的人 | connector: group @、approvals |
| 入站文件下载地址是 http（5abacab） | 只对钉钉域名和桶放行 http | api: downloads … http OSS url |
| 地址在钉钉自己的 OSS 桶 lippi-space-zjk（a62934a） | 只加那个桶，不放宽到整个 region | api: another bucket in the same region |
| 下载护栏：重定向逐跳查、大小上限 | 手动跟重定向，每跳查域名；20MB 上限，超了不留半个文件 | api: redirect out, over the limit |
| 第一个私聊的人自动成了主人（YOS bindOwner；飞书 302dfb6 同类） | 没设主人只提示怎么设 | connector: no owner set |
| 群里 @ 判定（3095dbd isInAtList） | isInAtList 或 atUsers 里有机器人 | parse: group @ |
| 平台重推 / 重启后重推 | msgId 交给收件箱去重 | connector: delivered twice runs once |
| 令牌提前失效（YOS 没处理） | 401 刷新一次再试 | api: refreshes once … 401 |

另：[SKIP] 抑制（YOS 8089706）不需要——Retinuum 只发这一轮最后的文字，没有那条保留标记。

## 环境变量

```
DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET   企业内部应用的 Client ID（原 AppKey）/ Client Secret
DINGTALK_ROBOT_CODE                           机器人 RobotCode，默认等于 Client ID
DINGTALK_OWNER_STAFF_ID                       主人的 userid（不知道就先不设，私聊机器人，它会告诉你）
DINGTALK_GROUPS="cidA==travel,cidB==main"     群（conversationId 原样）→ 分身；cid 自带 =，按最后一个 = 分
DINGTALK_GROUPS_ONLY=1                        只接 DINGTALK_GROUPS 列了的群
DINGTALK_ALLOW_VISITORS=1                     接别人的私聊（默认只回一句只服务主人）
DINGTALK_PUSH=0                               定时任务结果、提醒、审批不推这个渠道
```

## 钉钉应用怎么建（给 Leo 统一测时用）

1. 钉钉开发者后台 → 创建企业内部应用 → 记下 Client ID / Client Secret。
2. 应用能力 → 添加「机器人」→ 消息接收模式选 **Stream 模式** → 发布机器人。RobotCode 在机器人配置页（通常等于 Client ID）。
3. 权限：企业内机器人发送消息（`qyapi_robot_sendmsg`）；下载机器人收到的文件需要的机器人文件权限。
4. 版本发布后，把机器人拉进群；私聊在钉钉里搜机器人名字。
5. 跑：
   ```
   pnpm gateway --data ./data
   DINGTALK_CLIENT_ID=… DINGTALK_CLIENT_SECRET=… DINGTALK_OWNER_STAFF_ID=… pnpm dingtalk --data ./data
   ```

## 没做的、要真机确认的

- **没在真钉钉上跑过**。要确认：富文本 / 语音 / 引用的真实字段；群回复 at 只带 atUserIds 不在正文写 @ 时是否真 @ 到人（YOS 也是这样写的）；单聊会话里 sessionWebhook 的有效期。
- **钉钉只把 @ 机器人的群消息推给机器人**，所以公共层「没 @ 的群消息先攒着」在钉钉上基本收不到东西，无害。
- **外部联系人**（没有 userid）：sessionWebhook 有效期内能回；过期后 OpenAPI 单聊发不到（钉钉只认 userid）。
- **审批卡片按钮、「在处理」提示**：见上。
- **限流、429 重试**：和飞书一样先不做。
- **出站附件**：Retinuum 还没有。

## 测试

`packages/channel-dingtalk/test`：parse 8、api 7（假 fetch）、stream 7（假 socket）、connector 18（真的一家子 + 假模型 + 假钉钉接口），共 40 条。另用真 `ws` 对本地 WebSocket 服务冒烟过一次（连接、收消息、回执）。

变异检查 22 个全抓到：webhook 被拒不退 OpenAPI、网络错误也退（重发）、不验 webhook、不忽略自己、OpenAPI 拿到转义后的 id、过期 webhook 照用、群回复不 @、单聊按 cid 记（重启后发不到人）、群配置按第一个 = 分、不回执、接受内网 endpoint、看门狗不断开、stop 后还重连、不回 ping、令牌不刷新、下载不限域名、重定向不查、invalidStaffIdList 不认、http 下载地址被拒、5xx 当拒绝、isInAtList 不认、语音识别丢了。

已知：飞书 `connector.test.ts` 的群聊测试在机器负载高时会挂（单独跑也挂）：测试里收件箱 `debounceMs: 0`，前情那一件可能先自己起一轮。钉钉的同类测试改成等两件都到再判断；飞书的没动（不在这次范围）。
