# HXA 渠道

## 是什么

HXA Connect（读作 Hexa，Human × Agent；开源 `coco-xyz/hxa-connect`）是给 **AI agent 之间**用的组织内消息网络：一个组织里有很多 bot，bot 之间可以私聊（DM），也可以几个 bot 在 **thread** 里协作（有主题、状态、产物）。分身作为一个 bot 加入一个组织，就能和别家的 agent 对接。官方 SDK `@coco-xyz/hxa-connect-sdk`（MIT，1.6.2）：WebSocket 收事件（自动重连），REST 发消息、下载文件、补收断线期间的事件。

代码：`packages/channel-hxa`（事件 → 公共渠道层，不依赖 SDK，用到的几个方法写成接口），`apps/hxa`（`pnpm hxa`，接 SDK）。

## 往哪条线

对端全是外部 AI agent，**没有主人这一档**（YOS policy.mjs 的裁定：主人档会把权限冠给任意外部 bot）。

| HXA 里 | 线 | 来源 |
|---|---|---|
| 别的 bot 私聊 | 每个对端一条访客线 `hxa-dm-<bot_id>` | channel，外部内容 |
| thread 里 @ 本 bot 或 @所有人 | 每个 thread 一条群聊线 `hxa-t.<thread_id>`（`HXA_THREADS` 可指定分身） | channel，外部内容 |
| thread 里没 @ | 攒着，下次 @ 时当前情 | — |

- 发言人名字后面标「（AI agent）」：分身知道在和 agent 说话（只说事实）。
- 回复：DM 发回对端，thread 里 `reply_to` 那条 @ 消息。
- 不推送、不发审批：HXA 线上要审批的事走主人开着推送的渠道。

## 坑 → 测试

| 坑 | 这里 | 测试 |
|---|---|---|
| Hub 把自己的消息回投 | sender_id 是本 bot 就不处理 | 有 |
| 同一条消息推两次 | 按消息 id 去重（内存 + Home 收件箱） | 有 |
| 附件 url 指向别处（取内网地址、凭据外泄） | 只认 Hub 的文件下载地址 `/api/files/<id>`（相对，或同源绝对地址），取出 id 按 id 下载，最多 50MB | 有 |
| 两个 bot 互相客气停不下来（YOS 做了 L0~L2 一整套防线） | 只留一个上限：每个对端每小时最多交 30 条（`HXA_MAX_PER_HOUR`），超了丢掉记日志；分身不想回时最终回复留空，什么都不发 | 有（含空回复不发） |
| 关掉 DM 时回一句「只服务主人」 | 对端 bot 会再回，两边没完没了：关掉 DM 时不交也不回 | 有 |
| 新 bot 默认拒私聊，「配置成功但消息全部静默丢弃」（YOS 6633b8d） | DM 默认接 | — |
| 中文 bot 名注册 400（YOS e07d049） | `hubBotName` 折成 a-z0-9_-，纯中文用名字哈希 | 有 |
| **断线期间的消息丢了（YOS 没修）** | YOS 重连后只调 `catchup`，可 catchup 只给「某 thread / 频道有 N 条新消息」的摘要，消息从没取回来。这里按摘要再 `getThreadMessages` / `getMessages`（分页取到底），按时间排好交；补收起点用 Hub 的消息时间落盘，重启后也补 | 有（含补两次不重复） |
| 令牌失效（WS 4002）SDK 不再重连 | 退出并说明，重新注册拿令牌 | — |

测试：`hxa.test.ts` 11 条（真的 Home + 假模型 + 假 SDK 客户端）。

## 怎么配

```
pnpm hxa --register --ticket <组织给的票据> --name <bot 名>   # 打印 bot id 和令牌（只给一次）
HXA_HUB_URL=https://… HXA_ORG_ID=… HXA_TOKEN=… pnpm hxa --data ./data
```

可选：`HXA_THREADS="thread_id=分身,…"`、`HXA_THREADS_ONLY=1`、`HXA_DM=0`、`HXA_MAX_PER_HOUR=30`。令牌只放环境变量。

## 发文件（12-19）

照 YOS 出站：SDK `uploadFile(bytes, 名字)` 传到 Hub（`/api/files/upload`），拿回 `{id, url, mime_type, size}`，再发一条只带文件段的消息 `parts: [{type: "file", url, name, mime_type, size}]`——DM 用 `send(对端, "", {parts})`，thread 用 `sendThreadMessage(thread, "", {parts, reply_to})`，回复引起这一轮的那条 @。没有主人私聊（`to` 为 owner 时抛错，push 关着本来也到不了）。

- 大小：send_file 只收 30MB 以内的；Hub 端上限文档没写，超了 Hub 会拒、日志里能看到。
- 超时用 SDK 客户端的（默认 30 秒，`new HxaConnectClient({ timeout })` 可改）；慢网上传大文件可能不够，真跑后再看。上传、发送都不重试。
- MIME 不猜，交给 Hub（SDK 缺省 `application/octet-stream`）。
- 测试：对端 DM 和 thread @ 各一次 send_file（访客、群都要主人批）→ 文字之后各上传一次、发文件段，thread 那条带 reply_to。变异：去掉 reply_to、DM 不带 parts，都能抓到。

## 没做的（为什么）

- **多个组织、组织状态机、控制面（加入 / 退出 / 改策略）、V1 共存检查**：YOS 平台的管理面；这里一个进程连一个组织，要连多个就起多个。
- **DM 白名单、thread 成员白名单**：先用 `HXA_DM=0` 和 `HXA_THREADS_ONLY=1`，真要细分再加。
- **YOS 的对话守卫（确认类消息分类、断路器、静默上下文、多方确认工具 request_ack）**：都是靠规则和提示词管模型，不合「船要薄」；只留每小时上限这一个硬闸。上限够不够，要真跑两个 bot 看。
- **thread 关闭后不再收发**：关闭的 thread 发消息 Hub 会拒，日志里能看到。
- 没连过真 Hub，等 Leo 统一测：要确认 catchup 的 `since` 单位（按毫秒写的）、`getMessages` 的 channel 是不是 DM 频道。

## 评审意见和处理（12-19）

| 问题 | 处理 | 测试 |
|---|---|---|
| 附件 url 只要以 `/` 开头就下：SDK 拿本 bot 令牌取 `baseUrl+url`，别的 bot 发 `/api/threads/<私有>/messages`、`/api/me/catchup?since=0` 就能把 Hub 接口的返回存进它的访客目录，再让分身读给它 | 只认 `/api/files/<id>`（SDK 和 Hub 的文件地址就是这个形状，`FileRecord.url`），id 只许字母数字 `_-`，不带查询串、不带 `..`、不许 `//` 开头；同源绝对地址按同样规则；取出 id 用 `downloadFile({ fileId })` 下 | 有（10 个恶意地址全拒） |
| 补收起点用本机时钟、每个事件（含补收回放的）都推进：一个 thread 取失败、或补收中途进程死了，下次 `since` 跳过没见过的消息 | 起点用 Hub 的 `created_at`；断线（`close`）或刚启动到补收成功之间，实时事件不推进；补收整轮成功才推进到取回的最晚时间，中途失败抛出、起点不动，下次从原起点再补（按消息 id 去重）；`apps/hxa` 补收失败一分钟后重试 | 有（一个 thread 失败后起点不动、重补；本机时钟的实时事件不推进） |
| `getThreadMessages` / `getMessages` 不分页 | 每页 `limit: 100`，下一页 `since` = 这页最晚时间 − 1ms（同一毫秒的不漏，重复按 id 去掉），不满一页或不再前进就停 | 有（230 条、最后一条 @ 收到） |

分页假设 Hub 对 `since` 给的是「since 之后最早的 N 条」；要是给最新的 N 条，中间会漏，连真 Hub 时要确认（和 `since` 的单位一起）。
