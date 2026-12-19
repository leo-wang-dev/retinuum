# 第 12 块：客户端

## 配对

- `pnpm gateway pair --name iphone [--url https://<主机>]` 打印一次性链接 `…/pair#<码>` 和二维码：10 分钟有效、只能用一次，同名设备再生成旧码作废。
- 码放在 `#` 后面：浏览器不会把它发给服务器，不进代理和访问日志。页面读到后 POST /pair 换成**这台设备自己的** owner 令牌（clients.json 里单独一条），地址栏里的码马上抹掉。
- 码和令牌都只存 sha256。错码和令牌错一起限流（每 IP 每分钟 20 次）。
- 丢了手机：`pnpm gateway clients revoke iphone`，2 秒内断开它的连接，别的设备不受影响。

## 控制台（PWA）

- 网关在 `/` 提供 `apps/console/public`，Preact + htm，**不构建**（vendor 进来的 13KB 单文件，`pnpm --filter @retinuum/console vendor` 更新）。
- 页面：聊天（选分身，主人私聊）、审批（批一次 / 以后都可以 / 不行）、线（所有线的日志，只读）、分身（看、新建）、花费（今天花了多少、上限、记忆/沙箱开没开）。
- 安全：CSP 只许同源脚本、不许内联脚本、不许被别的页面嵌；令牌放 localStorage（同源脚本只有我们自己的，没有第三方代码）。静态文件只认目录里的普通文件（符号链接、..、不认识的类型都 404）。
- 协议版本：网关的 ready 带 `protocol`，对不上时控制台提示刷新（PWA 可能缓存了旧页面）。
- 实测（12-20，真模型 + 无头 Chromium）：配对 → 聊天拿到真回复 → 线、花费、分身都能看；手机尺寸下审批卡点「这次可以」后这一轮接着跑完。

## 推送

- **Web Push**：控制台「在这台设备上收通知」订阅；VAPID 密钥第一次用时生成在 `data/push/`（0600）。推什么：有审批等主人批、分身主动找主人（isProactive 的一轮）。内容端到端加密到设备，Apple/Google 的推送服务看不到。
- **锁屏批**：审批通知带「这次可以 / 不行」按钮（不给「以后都可以」：锁屏上误触代价太大）。service worker 拿不到令牌，按钮凭**对这一条审批的签名**（HMAC，密钥在 data/push/）调 /push/answer：只能批这一条，批过或过期就没用；伪造、改 seq 都 403，答过的 409。iPhone 的网页推送没有按钮，点开进控制台的审批页。
- **ntfy**（`RETINUUM_NTFY_URL=https://ntfy.sh/<很长的随机主题>`）：明文经过 ntfy 服务器，所以只发「有新消息」「#n 等你批」，不带任何内容；`RETINUUM_CONSOLE_URL` 配了就带点开的地址。
- 订阅失效（404/410）自动删掉。推送只是提醒，回话在控制台或渠道里。

调研见 `docs/research/protocols-clients.md` §6–§10。

## 桌面壳（Tauri）

代码：`apps/desktop`（Tauri 2.13.1 / tauri-build 2.8.1 / @tauri-apps/cli 2.13.1，全部锁精确版本）。`pnpm desktop:dev`、`pnpm desktop:build`（出 `.app`）。

- **只是个壳**：一个窗口直接装网关的控制台（远程页面），不打包前端、不另写 UI；控制台升级桌面不用重发。
- **首次运行页是唯一的本地页面**（`apps/desktop/ui`）：填网关地址，默认 `http://127.0.0.1:7421`；也能直接贴配对链接（`…/pair#码`），存的只是源（不存配对码），然后窗口转到那里。地址存在 app 配置目录的 `gateway.json`。
- **远程页面零 IPC**：唯一的命令 `save_gateway` 进 ACL（`build.rs` 的 app manifest），只在 `capabilities/setup.json` 里给了，那条 capability 不带 `remote.urls`，所以只有本地页能调；网关的页面什么都调不了。不开 shell、fs、通知插件。网关页面的 CSP 用服务器给的，壳不改；本地页自己有一条严格 CSP。
- **托盘**：打开 / 更换网关（删掉 `gateway.json` 重启，回到首次运行页）/ 退出。关窗口只是藏起来；macOS 点 Dock 图标重新显示。
- **不做系统通知**：调研原想桌面用 WebSocket 事件触发系统通知，但那要给远程页面开 IPC（通知 capability + remote URL），和「远程零 IPC」冲突；Web Push 在壳里也用不了（macOS WKWebView、Windows WebView2 嵌在应用里都不支持 Web Push / 推送用的 Service Worker）。桌面要提醒：浏览器里开着的控制台（Web Push）或 ntfy。以后真要，再单独加一个只开通知的 capability。
- **令牌仍在 WebView 的 localStorage**（和浏览器版同一份控制台代码），没按调研放钥匙串：放钥匙串同样要给远程页面开 IPC。存储在 app 自己的 WebView 数据目录里，换机或「更换网关」后要重新配对。
- **不做**：全局快捷键、快速对话窗口、自动发现网关、签名公证、自动更新。Rust 只有一个 `main.rs`（约 80 行）。
- 构建：macOS 只要 CommandLineTools + Rust 就能出 `.app`（`--bundles app`，不出 dmg）。`src-tauri/target/`、`gen/` 不进仓库；`Cargo.lock` 进仓库。

## 远程访问

文档：`docs/remote-access.md`。

- **网关不改监听**：永远 127.0.0.1，前面放 TLS。首选 `tailscale serve --bg --https=443 http://127.0.0.1:7421`（MagicDNS 名字 + 自动证书，只有 tailnet 能到）；自己的域名用 Caddy；Cloudflare Tunnel 也可以但要加 Access。不开 Funnel。
- **HTTPS 是硬要求**：Service Worker、Web Push、iPhone 主屏 PWA 都要安全上下文。配对：`pnpm gateway pair --name iphone --url https://<机器名>.<tailnet>.ts.net`，推送链接用 `RETINUUM_CONSOLE_URL` 指到同一个地址。
- **不信任代理带来的身份头**（Tailscale-User-Login 等），一律要设备令牌；也不加「本机来的免令牌」。
- **代理后面的限流**：默认按 socket 地址，代理后面全是 127.0.0.1，所有失败共用一个桶（攻击者能顺带让主人也被 429 一分钟，但拿不到东西）。新增可选 `RETINUUM_TRUST_PROXY=1`：按 `X-Forwarded-For` **最右**一跳算（`packages/home/src/gateway.ts` 的 `ipOf`）。原计划取最左一跳，改成最右：最左是客户端自己能写的，取它等于让攻击者每次换个假 IP 绕过限流；最右是紧挨着网关的那个代理看到的地址（Caddy 默认改写成真实客户端，Cloudflare 追加在最右）。只在网关只能经代理访问时开。
