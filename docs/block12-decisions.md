# 第 12 块：客户端

调研见 `docs/research/protocols-clients.md` §6–§10、§12。

## 设备节点

代码：`packages/home/src/devices.ts`（登记表 + `device` 工具），网关里的 node 连接在 `gateway.ts`。

- **令牌**：角色 node。两种来法：`pnpm gateway clients add phone --role node`；或主人的连接发 `{type:"node-token"}`，网关建一把叫 `<这把 owner 令牌的名字>-node` 的（同名的换掉）。手机 App 用后一种：开「设备节点」时用自己的 owner 连接现要一把，**不存**；吊销手机的 owner 令牌后，下次开节点就要不到了。node 令牌只能连、报能力、回结果，不能发消息、不能批、不能要令牌。
  - 没给配对加「node 标记」：App 已经有 owner 令牌，现要一把最简单；配对只出 owner 令牌，不变。
- **协议**（不加 PROTOCOL 版本：只多了几种消息，旧客户端不受影响）：
  - node 连上（hello → ready）后发 `{type:"node/advertise", capabilities:[{name, description, params}]}`，再发一次就整个换掉（主人在 App 里改了开关）。能力名 `字母开头的字母数字._-`、最多 64 个、说明 ≤1000 字；不合格就断开（4000 bad capabilities）。
  - 调用：网关发 `{type:"node/invoke", id, capability, args}`，设备回 `{type:"node/result", id, ok, value|error}`。最多等 60 秒。
  - 设备断开（或重连换了连接）：在等的调用**立刻失败**，不等 60 秒。
  - 结果帧上限 1MB（网关 WebSocket 本来的 maxPayload）：超了 ws 以 1009 断开这条连接，调用立刻失败；App 那边先自己量，超了回错误。图片按 `{image: <base64>, mimeType: "image/jpeg"|"image/png"}` 回，网关当图片给模型；其余转 JSON 文字，超过 5 万字截断。
  - 顺手修了：网关原来没接 WebSocket 的 `error` 事件，任何客户端发一帧超过 1MB，整个网关进程会崩。
- **`device` 工具**（list / invoke{device, capability, args}）：
  - **只在主人域的线上有**（`startHome` 按线的 trust 决定给不给，和记忆、技能「群聊访客不提供」同一个口径）；执行时再查一次 trust。群聊、访客线看不到这个工具。分身之间来信落在对方的主人私聊，那是主人域，沾染规则照常管。
  - 标 `outbound`：在主人的设备上做事（弹通知、改剪贴板）。本轮沾了外部内容就要主人批；没沾染时直接执行。代价：沾染后连 list 也要批（outbound 是按工具标的，不按动作）。
  - 结果**算外部内容**（包标记、让本轮沾染）：剪贴板、通讯录、短信这类都可能是外人写的。list 不算。
  - 工具说明只写事实（有哪些设备和能力以 list 为准、设备上会请主人允许、不在线调不到）。
- **同意在设备上**：没做调研里「新能力要主人在网关批准」那一套。App 里每个能力单独开关，缺省全关，打开就是主人同意；要系统权限的（定位、通知）第一次被调时系统再问一次。理由：设备是主人自己的，开关就在主人手里，网关再批一次是重复。

## APNs

代码：`packages/adapters/src/apns.ts`（`startApns`），网关 `apps/gateway/src/main.ts` 只在配了环境变量时开。

- **直连苹果**，不经 Expo 推送服务（exp.host 是多一个第三方）。token 认证：`.p8` 密钥签 ES256 JWT（`kid` = key id，`iss` = team id），50 分钟换一次（苹果要求 20–60 分钟）；HTTP/2（`node:http2`），一条连接复用。
- **环境变量**（密钥文件只给路径，内容不进任何配置）：
  - `RETINUUM_APNS_KEY_FILE`：Apple Developer → Keys 建的 `AuthKey_XXXX.p8` 的路径（建议放 data 外，chmod 600）
  - `RETINUUM_APNS_KEY_ID`：那把 key 的 Key ID
  - `RETINUUM_APNS_TEAM_ID`：开发者账号的 Team ID
  - `RETINUUM_APNS_TOPIC`：App 的 bundle id（`apps/mobile/app.json` 里是 `dev.retinuum.app`，用自己的账号签名时改成自己的）
  - `RETINUUM_APNS_ENV`：`sandbox`（缺省，开发版 App）或 `production`（TestFlight / 上架）
- **设备登记**：App `POST /push/apns {token}`（owner 或 node 令牌），存 `data/push/apns.json`（0600），一台设备（令牌名）一条。苹果回 410、`BadDeviceToken`、`Unregistered` 就删；`ExpiredProviderToken` 就换 JWT。
- **发什么**：和 Web Push 一样两种。
  - 审批：`category: "APPROVAL"`，自定义数据放在 `body` 里（expo-notifications 在 iOS 上把 `body` 当通知的 data），带 `{persona, thread, seq, sig}`——**和 Web Push 同一个签名**（`startPush` 返回 `sign`），所以按钮直接调现成的 `/push/answer`，不用令牌、只能答这一条、只能「这次可以 / 不行」。
  - 分身主动找主人的一轮：标题是分身名，正文截前 180 字。
  - **APNs 不是端到端加密**：标题、正文苹果看得到（Web Push 是加密的）。按要求发了截断的正文；嫌不妥可以改成和 ntfy 一样只发「有新消息」。

## 手机 App（Expo）

代码：`apps/mobile`。Expo SDK 58（`npm view expo version` = 58.1.4，12-20），React Native 0.88.2，依赖版本全部钉死（取自 expo 58.1.4 的 bundledNativeModules）。不用 expo-router：三个页签手写。

- **结构**：`lib/` 是纯 TS（协议客户端、配对链接、设备节点），在 node 里有测试（`apps/mobile/test`，跟着根目录 `pnpm vitest run` 跑，连真网关）；`app/` 是 React Native 界面和 expo 模块。代码不放 `src/`：根目录 `tsconfig` 只收 `apps/*/src`，RN 的类型和 node 的会打架。单独类型检查：`pnpm typecheck:mobile`（= `apps/mobile` 里 `tsc -p .`）。
- **协议**：和控制台同一套 WebSocket 协议（hello → ready，call/reply，home 事件），类型在 `lib/protocol.ts` 照抄了一份（网关那份依赖 node，App 里引不了），网关改 PROTOCOL 时要跟着改。
- **页面**：
  - 配对：扫 `pnpm gateway pair` 打的二维码（expo-camera）或粘贴 `https://<网关>/pair#<码>` → `POST /pair` → 令牌存 expo-secure-store（钥匙串）。
  - 对话：每个分身和主人的私聊（`history` 补历史，流式显示），发送 / 停。
  - 审批：在等的列表，这次可以 / 以后都可以 / 不行。
  - 设置：网关地址、收通知（注册 APNs token）、设备节点总开关和每个能力的开关、取消配对。
- **设备节点**：开着时另开一条 node 连接（令牌见上面「设备节点」）。能力：`location.get`（expo-location，前台权限）、`notify.local`（本地通知）、`clipboard.set`（expo-clipboard）。没做相机：要前台、要取景界面，等真需要再加。
- **锁屏审批**：通知 category `APPROVAL`，按钮「这次可以」（`isAuthenticationRequired`：要先解锁）和「不行」，都不把 App 拉到前台；监听在 `index.ts` 模块加载时就挂上，收到就 `POST /push/answer`。限制：App 被彻底杀掉时 iOS 不一定叫得醒 JS，按钮可能没反应——这时点通知本身进 App 的审批页批。
- **Leo 在手机上怎么试**（这台机器没有 Xcode，App 只做了类型检查，没在真机上跑过）：
  1. 网关要 HTTPS 才能从手机连：`tailscale serve --bg --https=443 http://127.0.0.1:7421`，然后 `pnpm gateway pair --name iphone --url https://<机器>.<tailnet>.ts.net`。
  2. **Expo Go 能试的**：配对、对话、审批页、设备节点（定位、本地通知、剪贴板）。`cd apps/mobile && npx expo start`，iPhone 上用 Expo Go 扫终端里的二维码（Expo Go 要是支持 SDK 58 的版本）。
  3. **Expo Go 试不了的**：远程推送。`getDevicePushTokenAsync`（原生 APNs token）和锁屏审批按钮都要**开发版（development build）**：Expo Go 用的是 Expo 自己的 bundle id 和推送证书，拿不到我们自己的 APNs token。两条路：
     - 有 Mac + Xcode：`cd apps/mobile && npx expo run:ios --device`（把 `app.json` 的 `ios.bundleIdentifier` 改成自己账号下的，Xcode 里选自己的 Team）。
     - 没有 Xcode：EAS 云端构建 `npx eas-cli build --profile development --platform ios`（要 Apple 开发者账号，第一次会让你登记设备 UDID），装好后 `npx expo start --dev-client`。
  4. 网关配上面 APNs 的五个环境变量（开发版用 `sandbox`）再启动，App 设置里点「在这台手机上收通知」。
