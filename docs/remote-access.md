# 远程访问：手机、别的电脑怎么连网关

网关**一直只听 127.0.0.1:7421**。外面要连，就在它前面放一个负责 HTTPS 的东西：首选 Tailscale Serve，其次 Caddy（自己的域名），Cloudflare Tunnel 也行。

## 为什么必须 HTTPS

- 浏览器只在**安全上下文**（HTTPS 或 localhost）里给 Service Worker 和 Web Push。手机走 `http://<局域网 IP>:7421` 打得开控制台，但收不到审批推送，离线外壳也不生效。
- iPhone 只有「添加到主屏幕」、并且从主屏幕图标打开的 PWA 才能订阅推送，这也要 HTTPS。
- 设备令牌放在 localStorage、走 WebSocket 第一帧；明文 HTTP 下同网段的人能看到。

## 首选：Tailscale Serve（手机和电脑都在同一个 tailnet）

1. 电脑和手机都装 Tailscale、登录同一个账号。
2. 管理后台 DNS 页打开 **MagicDNS** 和 **HTTPS Certificates**（第一次跑 serve 时没开它会提示）。证书由 Tailscale 自动申请、续期。
3. 网关照常起（`pnpm gateway`），然后：

   ```sh
   tailscale serve --bg --https=443 http://127.0.0.1:7421
   tailscale serve status          # 看到 https://<机器名>.<tailnet>.ts.net 就好了
   ```

   `--bg` 让它常驻（重启后还在）。关掉：`tailscale serve --https=443 off`；全清：`tailscale serve reset`。
4. 配对手机（另开一个终端，和网关用同一个 `--data`）：

   ```sh
   pnpm gateway pair --name iphone --url https://<机器名>.<tailnet>.ts.net
   ```

   终端打印一次性链接和二维码（10 分钟内、只能用一次，配对码在 `#` 后面，不会发到服务器日志里）。手机扫码打开 → 自动换成这台手机自己的令牌 → iPhone 再「分享 → 添加到主屏幕」，从主屏幕打开后在设置里开推送。
5. 推送里的链接要指向这个地址：起网关时设 `RETINUUM_CONSOLE_URL=https://<机器名>.<tailnet>.ts.net`。
6. 丢了手机：`pnpm gateway clients revoke iphone`，正连着的立刻断。

只有 tailnet 里的设备能访问，外网看不到。**不要开 Funnel**（那是公网）。

## 备选：Caddy + 自己的域名（公网可达）

域名解析到这台机器，Caddy 自动申请 Let's Encrypt 证书，WebSocket 不用另外配：

```caddyfile
retinuum.example.com {
    reverse_proxy 127.0.0.1:7421
}
```

网关仍然只听 127.0.0.1，只有 Caddy 的 443 对外。配对时 `--url https://retinuum.example.com`。这样等于整个控制台放在公网上，安全全靠设备令牌和下面的限流；能用 Tailscale 就别这么做。

## 代理后面的认证限流

网关对认证失败限流：同一个来源 60 秒内错 20 次，之后 60 秒一律 429。经过代理后，网关看到的来源都是 127.0.0.1——**默认所有人共用一个桶**：外面有人乱试令牌，你自己的手机也会一起被 429 一分钟（不会因此放过攻击者，只是会误伤自己）。

想按真实来源分开算，起网关时加 `RETINUUM_TRUST_PROXY=1`：网关取 `X-Forwarded-For` **最右边**那一跳（紧挨着网关的代理亲眼看到的地址）。

- 只在网关**只能经代理访问**时开（默认绑 127.0.0.1 就满足）；不然谁都能自己写这个头。
- 不取最左边：最左边是客户端自己能填的，取它的话攻击者每次换个假 IP 就绕过了限流。
- Caddy 默认不信任外来的 `X-Forwarded-For`，会改写成真实客户端地址；Cloudflare 会把它看到的客户端地址追加在最右。两种情况最右一跳都是对的。
- Tailscale Serve 后面不开也行：tailnet 里本来就只有你自己的设备。

## Cloudflare Tunnel

`cloudflared tunnel` 把 `http://127.0.0.1:7421` 接到 Cloudflare 上的一个域名，不用开端口、不用公网 IP，HTTPS 由 Cloudflare 提供，WebSocket 也能过。和 Caddy 一样是公网暴露：建议在前面加 Cloudflare Access（先登录才放行）。另外流量在 Cloudflare 那里是解密的，比 Tailscale（端到端加密）多一层信任。

## 不要做

- **不要在路由器上把 7421 端口转发出去**：明文 HTTP 直接上公网，令牌一路裸奔，推送也用不了。
- **不要 `--host 0.0.0.0` 又不加 TLS**：同一个 Wi-Fi 里谁都能看到令牌。真要局域网直连也只当临时调试用。
- 不要开 Tailscale Funnel 把整个控制台放到公网。以后真要公网，只开 `/hooks/*`。
- 不要加「本机来的免令牌」之类的规则：经过任何代理，外面的请求在网关看来都是 127.0.0.1。
- 不要把配对链接、令牌发到群里或贴进 issue；配对链接 10 分钟内谁先打开就是谁的。

## 桌面

`pnpm desktop:dev` / `pnpm desktop:build`（Tauri 壳，见 `apps/desktop`）。第一次打开填网关地址（本机默认 `http://127.0.0.1:7421`；别的电脑填上面的 https 地址），也可以直接贴 `pnpm gateway pair --name 这台电脑 --url …` 打出来的配对链接，一步配好。macOS 的 WebView 对非本机的明文 http 可能直接拦掉，远程一律用 https。桌面壳里收不到 Web Push（见 `docs/block12-decisions.md`），桌面要提醒就开着浏览器里的控制台或用 ntfy。
