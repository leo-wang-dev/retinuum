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
- 沙箱（`--sandbox`）在 Linux 上要 bubblewrap、socat、ripgrep；Ubuntu 24.04 以后还要放开 user namespace（`sysctl kernel.apparmor_restrict_unprivileged_userns=0`，并卸掉 `/etc/apparmor.d/bwrap-userns-restrict`），见 `.github/workflows/ci.yml`。
- 整体测试：`DASHSCOPE_API_KEY=... pnpm day-eval [--sandbox] [--memory]`，结果在 `docs/evals/day-*`；假模型版在单元测试里（`apps/day-eval/test`）。

## 文档

- [设计文档](docs/2026-12-04-harness-design.md)：架构和写的顺序
- 每一块的决定：`docs/block<N>-decisions.md`（每个取舍和理由），渠道细节在 [docs/block8-channels/](docs/block8-channels/)
- [心得](docs/insights.md)、[讨论记录](DISCUSSION.md)、[评测报告](docs/evals/)

## License

MIT
