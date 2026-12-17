# 第 6 块调研：沙箱 + 凭证（12-17）

## 要补的两个缺口
- **A**：bash 能 curl 抓网页，输出不算外部内容，沾染被绕过。
- **B**：非主人的线（群、访客、别的分身）能用 read/bash 读到主人的日志和记忆（现在所有线的 cwd 都是仓库根，data/ 就在下面）。

## 参照
- **Anthropic sandbox-runtime（srt，Claude Code 的 /sandbox）**：Apache-2.0，Node ≥22.12，依赖少（zod、commander、node-forge、socks5）。macOS 用 sandbox-exec（Seatbelt），Linux 用 bwrap 拿掉网络命名空间；网络全走宿主上的本地代理，按域名放行，解析到内网/元数据地址的拒连。读默认全放开（要自己 denyRead 收回），写默认全禁。可以当库嵌：`initialize(config, ask)` + 每条命令 `wrapWithSandbox(cmd, …, customConfig)`，customConfig 每次可给不同的文件规则（能按信任域区分）。代理开 `tlsTerminate`（实验性）后每个请求过 `filterRequest`，能拒、能改 header，看不到响应正文。问询回调只给 `{host, port}`，不说是哪条命令发起的。还是 0.0.x，接口在变。Claude Code 文档原话："Bash sandboxing isn't a security boundary"（read/edit 不在沙箱里，靠权限规则）。
- **Codex CLI**：Seatbelt / bwrap+seccomp；网络默认关，开了要另开本地代理才能按域名限；工作区里 .git 等保持只读；没提流量打标。
- **OpenClaw**：沙箱默认关（Docker/Podman/SSH）；`mode: non-main` 让群和频道会话一律进沙箱（就是缺口 B 的思路）；有一个约 2260 行的回环 MITM 出口代理，替身绑定目的主机，主机不对就拒。
- **Hermes**：SECURITY.md 原话"唯一的边界是操作系统"，审批和脱敏都只是启发式；建议把终端放进 Docker 等。
- **deepseek-harness**：只有 Linux Landlock 启动器，macOS 不隔离。
- **凭证"出口换真"**：Claude Managed Agents 的环境变量类凭证在沙箱里是占位符，出口处换真值，可限 allowed_hosts；Grok Bot 的 Secrets 其实就是环境变量（"描述可见、值不可见"），没有出口替换（论坛有用户报告明文泄露，未核实）。

## 最小方案（草案，待主人定）
- **A 唯一出口**：bash 一律跑在 srt 里，网络全走我们的代理回调。主机在档案 domains 里放行并记"联过网"；主人线档案外的主机放行并记（或拒，见问题 1）；群/访客线拒，提示用 web_fetch。bash 跑完时如果联过网，结果标外部 → 接现有沾染规则。不联网的 bash 照常不审批。归因：近似（联网时正在跑的 bash 全标，偏安全）或给 srt 打 ~3 行补丁把命令编号传给回调。
- **B 信任域的文件规则**：非主人线的 fileRoots 只给它自己的工作目录；bash 用 customConfig `denyRead: [data/, ~]`、`allowWrite: [工作目录, 临时目录]`；srt 不可用时这些线直接没有 bash（fail-closed）。所有线的 cwd 挪出仓库根。测试：访客线里 `cat data/threads/main/owner-dm.jsonl` 必须失败。
- **凭证**：macOS Keychain 存主密钥加密一个文件，只写不读；模型只拿替身 `rtv_<分身>_<名字>_<随机>`；代理 tlsTerminate 后在 filterRequest 里按（分身 × 主机 × header）换真值，主机不对就拒并记日志（参照 OpenClaw）。
- 估计自己写 250–350 行（不含测试），其余复用 srt 和现有 decide / fileRoots / domains / wrapExternal。

## 待主人定
1. 主人线访问档案外的主机：放行只打标，还是拒？
2. 给 srt 打补丁做精确归因，还是先用近似归因？
3. tlsTerminate 还是实验性的：证书钉扎、mTLS、WebSocket 换不了替身；Node 程序信不信 srt 的证书（NODE_EXTRA_CA_CERTS）没验证。
4. 只换 header：凭证在 body/query 里的服务用不了；登录换回的新 token 会明文回到沙箱。
5. 沾染后 web_fetch 不审批，GET 参数仍可外泄（现有规则的口子）。
6. srt 0.0.x、sandbox-exec 在 macOS 上已标过时，升级要盯。
