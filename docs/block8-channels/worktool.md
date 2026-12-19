# 企微真号渠道（WorkTool / 星云）

## 是什么

一个**真人企微号**（不是企微机器人应用）坐在很多个群里，分身借这个号在群里说话。YOS 里叫 `worktool` 渠道，用来做跟单分身（采购群、工厂群）。两种驱动二选一：

- **WorkTool**：一台常开的安卓手机上跑 RPA，WorkTool 云把群消息 HTTP 回调过来，发消息调它的 `sendRawMessage`。
- **星云**（推荐）：iPad 协议云设备（`api.xingyapi.com`）。控制台把事件签名转发到本机回调，发消息、下载图片、语音转文字都走它的 API。比 WorkTool 多了消息 id、群 id（roomId）、发言人 userId、可靠的 @。

代码：`packages/channel-worktool`（`connector.ts` 群消息 → 公共渠道层，`worktool.ts` / `xingyun.ts` 两种传输，`http.ts` 回调服务），`apps/worktool`（`pnpm worktool`）。

## 往哪条线

- **只接群**，私聊这一期不回（和 YOS 一样；星云私聊怎么回发也没核实过）。
- 每个群一条群聊线 `worktool-<群 id>`，默认归 main，`WORKTOOL_GROUPS` 可指定分身。默认只在 @ 本号时回，没 @ 的攒着当前情（公共渠道层）。
- 群 id：星云直接用 roomId；WorkTool 回调只有群名，用群名的哈希（会话 id 只能是字母数字），群名存 `<data>/worktool/groups.json`，发消息按群名发。
- **主人**：只有星云认（`WORKTOOL_OWNER_ID` = 主人的企微 userId），主人在群里说的话算主人的话。WorkTool 只有昵称，谁都能改成主人的昵称，所以不认主人：群里人人都按外部内容。
- **不推送、不发审批**（push 关）：群线要审批的事，卡片发到主人开着推送的渠道（飞书等）。

## 比公共渠道层多做的：等一会儿再交

- **@ 之后等 4 秒**：紧跟着发来的图、字一起交给分身（YOS 14ebc3c：常见先 @ 再补图）。这一批都交给 Home，同一轮里处理，回复最后一条、@ 引起这一批的人。
- **先发图再 @**：没 @ 的带附件的消息先留 2 分钟，期间有人 @ 就一起交；过时按普通群消息交。原因：公共渠道层攒群消息时**只留文字**，附件会丢（见下文「想要的公共层改动」）。
- **smart 群**（`WORKTOOL_SMART_GROUPS`）：每条都交给分身，由它决定回不回。静下来 8 秒才交，从第一条起最多等 30 秒，所以一阵聊天是一轮。主人自己在群里接话时，攒着的作废，分身不插嘴（YOS 418b61b）。

### smart 模式在 Retinuum 里怎么「不回」

YOS 让模型回 `[SKIP]`，出站再拦掉。Retinuum 里一轮的最终回复为空，公共渠道层就什么都不发（`deliver` 里 `text` 为空直接返回），有测试（`smart group … an empty final reply sends nothing`）。**但模型不知道这件事**：群聊线的提示里只说「你的回复群里的人都看得到」，没说可以不回、怎么不回。所以现在要用 smart 群，得把这个群指给一个专门的分身（`WORKTOOL_GROUPS=<群id>=gendan`），在它的做法（AGENT.md）里写清什么时候该说话、「不用说话时最终回复留空，什么都不会发出去」。更好的做法是公共层支持 smart 群，由 Home 给这条线加一句事实，见下文。

## YOS 的坑 → 测试

| YOS 踩过的 | 这里 | 测试 |
|---|---|---|
| WorkTool `atMe` 恒为 false | 按「@本号昵称」认，去掉后交给分身 | `worktool.test` 第 1 条 |
| 回调不带 messageId、快速连发复用 id（eca7d7a） | 有 id 按 id+类型+内容；没 id 只挡 15 秒内同群同人同内容（滑动窗口） | 有（含 15 秒后同一句算新消息） |
| 语音先来一条空转写 | 空的忽略 | 有 |
| 手机状态事件、无名群消息 | 忽略（无名群会串到一起） | 有 |
| @ 后紧跟着补图（14ebc3c） | 等 4 秒一批交 | 有 |
| 缓冲挤掉照片（87289bd） | 带附件的未 @ 消息先留着 | 有 |
| 存图后缀不对 read_image 拒（0261bb4） | 按字节头认 jpg/png/webp/gif | 有 |
| 回调没鉴权（1dfc02d 补了路径密钥） | WorkTool 必须设路径密钥（定长比较）；星云必须验签，否则 401；默认只听 127.0.0.1 | 有 |
| 星云 17 位群 id、userId 超出安全整数 | 收按原文成字符串；发时按原文写数字（YOS 发 @ 时 `Number(userId)` 会丢精度） | 有 |
| type 10 @ 编码、手打 @ 没有 @ 段（f1f11bf） | 两种都认，@所有人不算 | 有 |
| 引用本号消息算 @（87fe7bb） | 算 @，被引用内容单独按外部内容给 | 有 |
| 同一条语音换 id 再推一次 | 按 appInfo 只收一次，语音转文字 | 有 |
| 本号发的消息同步回来 | 发言人是本号一律不处理 | 有 |
| 停机后补收到旧 @，事后突然回话（9858377） | 超过 10 分钟的 @ 当普通消息 | 有 |
| 停机期间的推送落空 | syncKey 落盘（处理完才存），启动时补收一次 | 有 |
| 查询临时失败丢 @（4be4207） | 本号信息查不到时这条 5 秒后重试，最多 3 次 | 有 |
| 主人接话后分身还插嘴（418b61b） | smart 群里主人说话，攒着的作废 | 有 |
| 群改名、无名群、同名群（811dab8、824418b、4ca79b9） | 星云按 roomId，不受影响；WorkTool 仍按群名，要求群名唯一、改名后是新群 | — |

测试：`xingyun.test.ts` 15 条（协议 4 + 传输 11），`worktool.test.ts` 9 条，都是真的 Home + 假模型 + 假接口 + 真 HTTP 回调。

## 怎么配

```
pnpm gateway --data ./data
# 星云
XINGYUN_INSTANCE=inst_… XINGYUN_API_KEY=… XINGYUN_CALLBACK_SECRET=whsec_… \
WORKTOOL_ROBOT_NAME=王旭 WORKTOOL_OWNER_ID=<主人 userId> pnpm worktool --data ./data
# WorkTool
WORKTOOL_ROBOT_ID=… WORKTOOL_CALLBACK_SECRET=<随机串> WORKTOOL_ROBOT_NAME=王旭 \
WORKTOOL_PUBLIC_BASE=https://<公网基址> pnpm worktool --data ./data
```

- 回调服务默认 `127.0.0.1:8799`（`WORKTOOL_HOST` / `WORKTOOL_PORT`），公网用反向代理进来。星云控制台回调地址填 `<公网 https>/xingyun/callback`；WorkTool 设了 `WORKTOOL_PUBLIC_BASE` 时启动时自动登记 `<基址>/worktool/callback/<密钥>`。
- 群 id 第一次有人说话时日志里打出来，用来配 `WORKTOOL_GROUPS`、`WORKTOOL_GROUPS_ONLY=1`、`WORKTOOL_SMART_GROUPS`。
- 密钥只放环境变量。

## 发文件（12-19）

模型调 `send_file` 附上的文件，公共渠道层发完文字后逐个交给传输（`GroupSender.sendFile`）。只发进群（这个渠道不发私聊）。

- **星云**：照 YOS `uploadAndSend`——先上传（`/api/cdn/uploadImage` 或 `uploadFile`，文件 base64 放在 JSON 里，超时 5 分钟），再发（`/api/message/sendImage` 带上传结果；`sendFile` 带上传结果加 `name`）。jpg/png/gif 按图片发，其余（含 webp）按文件。上传请求体上限 50MB（base64 后原文件约 35MB），send_file 本来只收 30MB 以内的，不另查。发文件不 @ 人。上传、发送都不重试：超时的时候可能已经发出去了。
- **WorkTool：不做**。发文件的指令（type 218）只带 `fileUrl`，由手机自己去下载，地址必须公网能访问。YOS 是把文件复制进一个静态目录、拼上 `WORKTOOL_PUBLIC_BASE`（另外架的公网文件服务）。Retinuum 没有这样的服务；拿回调服务对外放文件等于新开一个「谁拿到链接都能下」的口子（还得管过期、清理），不在这一步做。WorkTool 的 sender 不给 `sendFile`，公共渠道层在回复里说一声发不了（群里只说文件名、不露路径）。要做的话：先有一个带过期签名链接的文件服务，再加 218。
- 测试：星云群里 @ → 主人批 send_file 两次（图片、pdf）→ 先发文字，再 uploadImage+sendImage、uploadFile+sendFile（内容、群 id 按原文）；WorkTool 同样的请求只发一条 203，里面说附件发不了、不带本机路径。变异：图片后缀、文件 name、传输没 sendFile 时不挂，都能抓到。

## 没做的（为什么）

- **私聊**：YOS 也不回；星云私聊的 conversationId 怎么写没核实过。
- **撤回工具、群人设热加载、群回合开头说明、跟单扩展事件、`group_messages` 工具**：都是 YOS / 跟单业务自己的东西。
- **真人在本号手机上打的字**：本号的消息一律不看，所以看不到（YOS 把它当主人在接话）。要分清得做 YOS 那套回声识别。
- **WorkTool 认主人**：只有昵称，可冒充，故意不做。
- **星云测试注入目录**：测试用假接口代替。
- 没在真设备上跑过，等 Leo 统一测。

## 评审意见和处理（12-19）

| 问题 | 处理 | 测试 |
|---|---|---|
| 星云验签不看 `x-nebula-timestamp` 新不新，`seen` 只在内存：截下来的请求能重放 | 时间戳和本机差 5 分钟以上 401（秒、毫秒都认）。窗口内的重放按消息 id 去重；重启后 `seen` 没了，但 Home 收件箱按消息 id（`x<id>`）落盘去重，所以不另存 | 有（±6 分钟拒、毫秒收） |
| 星云回调先收满 20MB 再验签 | 回调路由先看签名头（缺了、时间戳不对直接 401，不读请求体）；请求体上限 1MB（事件都小，图片另取），`Content-Length` 超了直接 413；WorkTool 仍 20MB（回调带 base64 图） | 有（请求体没发完就 401、2MB 413） |
| 星云事件全局串行：一条语音转写（~45 秒）、接口重试（30 秒×3）堵住所有群，堵 10 分钟后真 @ 被当成积压的旧 @ | 每个群一条队列，群之间并行、群内按顺序 | 有（A 群卡住时 B 群照常） |
| syncKey 在排队的事件处理前就落盘，中途崩了这些事件丢 | 事件处理完（或 3 次都失败放弃）才存；群之间并行时不越过还没处理完的 key；启动补收一页处理完才存这页的 key | 有（回调路径）；启动补收路径没单测 |
| WorkTool 没 messageId 时按固定 15 秒格子去重，隔 1 秒的重投跨格子就漏 | 记「同群同人同内容 → 上次收下的时间」，15 秒内再来就丢（滑动窗口，从收下那次算） | 有（跨格子边界的 1 秒重投） |
