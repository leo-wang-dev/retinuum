# Retinuum

一个从零写的私人助理 Agent Harness：给一个人配一个（以后是一组）AI 分身，替主人记事、跑腿、接待。

> 进行中。设计里的 9 块都写完了（第 9 块：整体测试），还没在真平台上跑过。

## 现在能做什么

- **日志优先**：每一步（收到的消息、模型请求和回复、工具调用和结果）先写进只追加的事件日志，上下文由日志投影出来，可以逐字重建发给模型的请求。
- **崩溃续跑**：进程被杀后重启，从日志判断停在哪一步接着干；可重跑的工具重跑，不可重跑的告诉模型"结果未知"，并清理残留的子进程组。
- **停止闸**：中断、插话、排队、打转检测、步数上限、每日预算。
- **上下文压缩**：清理旧工具输出 → 写带出处编号的摘要检查点（主人原话由代码原样保留）→ 超长重试；模型可用 `history_read` 按编号翻原文。附压缩评测（`pnpm compact-eval`）。
- **收件箱和群**：主人的话和外面的内容（网页、群成员、访客）分开标；读过外面内容的一轮，往外发、写东西要主人点头。
- **多个分身**：每个分身自己的记忆、技能、工作目录；分身之间互相交代事情。
- **定时任务、长期记忆、沙箱**（沙箱默认关）。
- **网关 + 渠道**：网关常驻跑一家子分身；飞书、钉钉、企微（智能机器人 / 真号）、邮箱、微信、HXA、二元空间各是一个连上网关的进程。
- **控制台**（网关自带的网页，手机加到主屏就是个 App）：聊天、审批、线、分身、渠道、密钥、花费。
- **分身各自的工具和预算**：主人在控制台「分身」页给某个分身限定能用的工具（如 `group:fs, web_fetch`）和每天预算；一家子合起来的上限还在外面。分身自己改不了。新建分身可以从模板开始（家庭管家、工作助理、学习伙伴）。
- **密钥仓库**：主人在控制台「密钥」页录入（macOS 存钥匙串，别处存加密文件），分身在工具里写 `{{vault:名字}}` 用（web_fetch 的 headers/body、bash 的 env），看不到值；工具输出里的值换回引用。主人在聊天里贴的像密钥的文字自动收进仓库。删的时候可以调服务商的吊销接口。
- **每日总结**：控制台聊天页点「开启每日总结」，分身自己用定时任务设好，每天推一份。
- **终端演示**：`pnpm chat`。

## 用法

```bash
pnpm install
pnpm test          # 单元测试
pnpm typecheck
DASHSCOPE_API_KEY=... pnpm chat   # 默认模型 bailian/deepseek-v4.1-flash；没设 key 的话第一轮才报错
```

常驻跑（网关 + 渠道）：

```bash
DASHSCOPE_API_KEY=... pnpm gateway --data ./data          # 只听本机；--host 对外时口令走明文 ws://，前面要套 TLS
FEISHU_APP_ID=... FEISHU_APP_SECRET=... FEISHU_OWNER_OPEN_ID=... pnpm feishu --data ./data
pnpm chat --connect ws://127.0.0.1:7421 --data ./data      # 终端也能连上来
```

- 渠道的 `--data` 必须和网关的一样（口令、附件、发送记录都在那里；不一样会直接报错）。各渠道要的环境变量见 `apps/<渠道>/src/main.ts` 开头和 [渠道文档](docs/block8-channels/)。
- 同时开几个渠道时，`RETINUUM_PUSH=feishu` 让定时任务结果、提醒、审批只推这一个（不设就每个都推一遍）。
- 交给守护进程（pm2、systemd）管：网关断了渠道会退出、重启后等网关最多 2 分钟。让守护进程直接跑 `node --import tsx …`，不要经过 pnpm/npx（只杀到外壳时真正的进程还活着）。同一个数据目录只能开一个网关（`data/home.lock`）。
- 网关和渠道要在同一台机器上（附件、要发的文件按路径交接）。
- 控制台「渠道」页看哪些渠道在跑、最近一次发送出错，以及每个渠道的启动命令和要设的环境变量名（凭证只放环境变量，控制台不收）。
- 密钥仓库在 Linux 上用 `data/vault.json`（AES-256-GCM）；钥匙放 `RETINUUM_VAULT_KEY`（32 字节 base64），不设就生成 `data/vault.key`。macOS 想用文件版设 `RETINUUM_VAULT_BACKEND=file`。能挡什么、挡不住什么见 [第 13 块](docs/block13-decisions.md)。
- 沙箱（`--sandbox`）在 Linux 上要 bubblewrap、socat、ripgrep；Ubuntu 24.04 以后还要放开 user namespace（`sysctl kernel.apparmor_restrict_unprivileged_userns=0`，并卸掉 `/etc/apparmor.d/bwrap-userns-restrict`），见 `.github/workflows/ci.yml`。
- 整体测试：`DASHSCOPE_API_KEY=... pnpm day-eval [--sandbox] [--memory]`，结果在 `docs/evals/day-*`；假模型版在单元测试里（`apps/day-eval/test`）。

## 文档

- [设计文档](docs/2026-12-04-harness-design.md)：架构和写的顺序
- 每一块的决定：`docs/block<N>-decisions.md`（每个取舍和理由），渠道细节在 [docs/block8-channels/](docs/block8-channels/)
- [心得](docs/insights.md)、[讨论记录](DISCUSSION.md)、[评测报告](docs/evals/)

## License

MIT
