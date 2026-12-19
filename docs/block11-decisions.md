# 第 11 块：协议接入

## MCP 桥

`apps/mcp`（`pnpm mcp`）：Claude Code / Cursor 拉起的 stdio 进程，用 adapter 令牌连网关，把分身当一个工具给它们用。依赖 `@modelcontextprotocol/server` 2.6.0（v2 线，钉死）和 zod，只在这个应用里，核心包不引。

**接到 Claude Code**：

```sh
pnpm gateway clients add claude --prefix mcp-claude- --trust owner   # 打印令牌，只显示这一次
claude mcp add retinuum -e RETINUUM_TOKEN=<令牌> -- pnpm --silent --dir <仓库目录> mcp
# 网关不在默认地址时加：-- pnpm --silent --dir <仓库目录> mcp --gateway ws://<主机>:<端口>
```

Cursor 一样：`command: pnpm`，`args: ["--silent", "--dir", "<仓库目录>", "mcp"]`，`env: {RETINUUM_TOKEN: …}`。令牌只放在客户端的 MCP 配置里，不进仓库。

**定了的**：

- **工具只有三个**：`ask({text, persona?})`、`wait({ticket})`、`personas()`。不给列会话、读主人私聊、审批（调研 §1）。
- **桥不知道自己的线前缀**：网关的 `ready` 帧里加了 `client`（令牌名）和 `scope`（adapter 的范围），`connectGateway` 返回的对象上有 `home.client`、`home.scope`。用 owner 令牌（没有范围）启动会直接报错退出。
- **一个桥进程一条线** `<前缀>main`，ask 排队一个一个问：同一条线上同时来的几条会被收件箱合成一轮，两边拿到同一段回复（调研 §12-1）。
- **按 msgId 认自己的那一轮**：网关给 adapter 的 msgId 加了「令牌名:」前缀，桥等 `msgIds` 里有 `<client>:<msgId>` 的 turn-done，不认「下一个做完的轮」。
- **长任务**：等约 50 秒还没做完就返回一段文字，带 ticket，让调用方调 `wait({ticket})` 再等 50 秒；客户端给了 progressToken 时，等的时候每 10 秒发一次进度通知（支持「有进度就续期」的客户端不会超时）。ticket 取过结果就作废。
- **审批**：网关只给 adapter 一句不带参数的「在等主人批（#n）」。这条提醒现在带上了线（`notice.key`，可选字段），桥据此把「在等主人在他的渠道里批 #n」写进还没做完的返回或最后的回答。调用方批不了。
- **文件**：只列文件名（本机绝对路径对调用方没用，也不该给）。
- **trust / source / 沾染**：全由网关按令牌范围定（主人域、算事件、沾外部内容：这一轮的对外动作要主人批），桥不填。

**坑**：

- stdout 只放协议数据，日志全写 stderr。`pnpm --silent` 再保险一层（pnpm 的脚本横幅不进 stdout，但别依赖它）。
- stdin 关了（客户端退出）就退出；和网关断了也退出（客户端下次调用时会重新拉起）。
- SDK v2 的 stdio 入口用 `serveStdio(factory)`：同一个工厂同时服务 2025 版的 `initialize` 开场和 2026-07-28 版的新开场。

## ACP 桥

`apps/acp`（`pnpm acp`）：编辑器（Zed 等）拉起的 stdio 进程，ndjson，用 adapter 令牌连网关。依赖 `@agentclientprotocol/sdk` 2.15.0（钉死；它把 `@modelcontextprotocol/server ^2.4` 列成 peer，所以也装了 2.6.0）。

**接到编辑器**（Zed 的 `agent_servers` 为例）：

```sh
pnpm gateway clients add zed --prefix acp-zed- --trust owner
```

```json
"agent_servers": { "Retinuum": { "command": "pnpm", "args": ["--silent", "--dir", "<仓库目录>", "acp"], "env": { "RETINUUM_TOKEN": "<令牌>" } } }
```

**定了的**：

| ACP | 做法 |
|---|---|
| `initialize` | 只收文字（不声明图片、音频、嵌入上下文），`loadSession: false`，不要认证 |
| `session/new` | 线 `<前缀><8 位随机>`，sessionId 就是线名；cwd 只记日志，不改分身的工作目录；带来的 `mcpServers` 不接，记一行日志 |
| `session/prompt` | 几段文字用换行拼起来投进去；有非文字的块就报 invalidParams；一个会话同时只跑一条 |
| 流式 | 这条线的 `delta`（文字）→ `agent_message_chunk`；`tool/call` → `tool_call`（in_progress）；`tool/result` → `tool_call_update`（completed / failed，带文字结果） |
| 结束 | 等 msgId 对上的 turn-done：`end_turn`；这一轮被叫停（aborted）→ `cancelled`。模型没流式输出时，把最后的回答补成一段 chunk；有附件就列出路径（编辑器就在主人本机） |
| `session/cancel` | `abort` 这条线；还在收件箱里没开始的那条叫停没有 turn-done，最多等 3 秒按 `cancelled` 结束 |

- **审批不转给编辑器**：调研 §4 原想用 `session/request_permission` 让编辑器答，但那要 adapter 能答审批，网关明确不许（adapter 可能是被注入的 Agent）。现在只发一段 chunk「在等主人在他的渠道里批 #n」，主人在飞书 / 控制台批了，这一轮接着跑完。
- fs/*、terminal/* 不用：分身用自己的工具和工作目录。

**坑**：

- SDK 1.x → 2.x 改了写法：现在是 `agent({name}).onRequest(methods.agent.xxx, …).connect(ndJsonStream(…))`；通知要按顺序发完再回 prompt 的结果（桥里串成一条 promise 链）。
- stdin 关了、ACP 连接关了、和网关断了都退出。
