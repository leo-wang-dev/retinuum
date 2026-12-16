# 客户端调研：桌面端 / 手机端怎么做（12-16）

主人 12-16：以后要和 Grok Bot 一样有桌面端、手机端，给自己用；Grok Bot 是最大的竞品。本文只调研客户端；Grok Bot 的完整竞品分析另做（`research/grokbot.md`）。

**结论（建议）**：第 8 块做网关时，先做"网关自带的网页控制台（PWA）+ Tailscale Serve"，推送用 ntfy。原生 App 等真需要两种能力时再做：一是把手机传感器（位置、相机、通讯录）当工具用，二是在锁屏上直接批准。协议现在就留好两个口子：设备节点（node）角色和推送注册（`push.register`）。

## 1. Grok Bot（xAI，官方文档）

- 2026-08-11 公测，11-11 发布 1.0。一个"chief of staff"统筹多个专项 bot，bot 之间在群聊里协作。同一用户的所有 bot 共用一台云电脑，每个 bot 一块屏。<https://docs.grok.com/grok-bot/how-grok-bot-works>
- **桌面端**（mac / Win / Linux）功能最全，测试 routine、示范教学、修复云电脑只能在桌面做。<https://docs.grok.com/grok-bot/settings-and-notifications>
- **手机端**（iOS / Android）：
  - 聊天、语音、管理 bot 和 routine；
  - 远程看云电脑、接管它（比如过验证码）；
  - 批准卡片：允许一次 / 拒绝、发送 / 丢弃草稿；
  - iPhone 接了 Siri、快捷指令、实时活动。

  <https://docs.grok.com/grok-bot/mobile>
- **其他入口**：Slack、Teams、会议、在 X 上 @bot。
- **批准**：可以选"总是允许"。routine 或别的 bot 发起的批准约 30 分钟后过期。<https://docs.grok.com/grok-bot/security/approvals-and-auto-review>
- **通知**：每个 bot 单独设置。
  - 人在桌面活跃时只推桌面；
  - "任务完成"不推手机；
  - "等你回复"大约 3 分钟后才推到手机。
- **没查到的**：客户端和后端用什么协议；推送走 APNs/FCM 还是自建；有没有公开 API。

**要请主人转问 Grok Bot 的问题**：
1. 手机上实际会响的推送有哪几类？能在锁屏直接批准吗？
2. 批准过期后，bot 是重新问、重试，还是放弃？
3. routine 的结果回到原对话，还是另开线程？推送文案长什么样？
4. 和 chief of staff 对话时，能看到下面各专项 bot 的线程吗？它们各自推送吗？
5. 能用 API 或 webhook 驱动 bot 吗？

## 2. OpenClaw（`refs/openclaw`）

- **协议**：只有一条网关 WebSocket。连接时声明角色（operator / node / worker）和权限范围；网关先发挑战，设备用自己的密钥签名应答。schema 用 TypeBox 写。见 `docs/gateway/protocol.md`、`docs/gateway/protocol/handshake.md`。
- **发现**：局域网用 Bonjour，跨网络用 Tailscale MagicDNS，都不行就退回 SSH 转发。手机首次远程连接必须走 wss 或 Tailscale Serve。见 `docs/gateway/discovery.md`。
- **配对**：扫二维码或输入 setup code，里面带 10 分钟有效的一次性令牌和证书指纹。见 `docs/gateway/pairing.md`。

| 客户端 | 技术 | 要点 |
|---|---|---|
| 网页控制台 | Vite + Solid，由网关托管 | 可装成 PWA，支持 Web Push |
| macOS 菜单栏 | SwiftUI | 快捷键聊天、语音唤醒；同时以设备节点身份提供执行命令、相机、屏幕等能力 |
| iOS | SwiftUI，已上架 | 以设备节点身份连接；聊天、语音、批准、分享扩展、手表 |
| Android | Kotlin / Compose，已上架 | 扫码配对；提供相机、位置、短信、通讯录、日历等工具；用前台服务保持连接，不用 FCM |
| Linux / Windows | Tauri 包网页控制台 | 托盘常驻 |
| TUI | 终端 | 连同一个网关 |

手机能力当工具用：网关通过 `node.invoke` 调用设备上的命令。危险命令默认关闭，要在网关侧白名单里打开（`docs/nodes/device-commands.md`）。

## 3. Hermes / Alma

- **Hermes**：
  - Electron + React 桌面端，后台起一个无界面的服务，界面通过 JSON-RPC/WebSocket 连上去（`refs/hermes/apps/desktop/README.md`）；
  - 没有原生手机 App，手机上用浏览器或 Telegram 等渠道。
- **Alma**：闭源 Electron 应用，手机端在 beta。手机通过端到端加密的中继连电脑，中继可以自己部署；扫码配对，同一 Wi-Fi 下直连。<https://alma.now/docs/guide/mobile>

## 4. 后台任务做完，怎么推到手机

| 方式 | 谁在用 | 要点 |
|---|---|---|
| APNs | OpenClaw iOS | 上架版走官方中继；自己编译的版本由网关直连 APNs |
| 前台服务 | OpenClaw Android | 一直保持 WebSocket 连接，不用 FCM |
| Web Push | OpenClaw 网页版 | 推送里只写泛化文案，点开再进需要登录的页面 |
| ntfy | Hermes | 渠道插件 |
| 聊天软件私信兜底 | OpenClaw、Hermes | Slack / Telegram / Discord |

## 5. 一个人用，最省事的路线

1. **网关托管 PWA + Tailscale Serve**：
   - 手机和电脑都装 Tailscale，把网页添加到主屏就能用；
   - 推送用 ntfy；
   - 身份直接用 Tailscale 的，不用自己写配对。

   代价：
   - 拿不到手机传感器；
   - iOS 后台推送不如原生可靠；
   - 不能在锁屏上直接批准。
2. **桌面要托盘或快捷键**：用 Tauri 包同一个 PWA。
3. **要用手机能力当工具**：用 Expo / React Native 写，能复用协议层的 TypeScript 代码；自己签名用 TestFlight，网关直连 APNs。
4. **不建议**：一开始就写 SwiftUI 加 Kotlin 两套原生 App，那是团队规模的投入。
