# 协议接入 + 客户端调研（12-19，给第 11、12 块）

范围：§5.11 的五种协议适配器（MCP、OpenAI 兼容、Webhook、ACP、A2A），和 `remaining-plan.md` 第 12 块的客户端（PWA 控制台、推送、远程访问、Tauri、Expo 手机 App）。客户端的大方向见 `research/clients.md`，这里不重复，只补「怎么接到我们的网关上」。

说明：`refs/` 下几个仓库都是浅克隆（只有 1 个提交），翻不了 git 历史。OpenClaw 的坑是从 `refs/openclaw/CHANGELOG/*.md` 里搜 fix/harden/reject 找出来的，Hermes 的坑来自它的文档和代码注释。

## 结论（先看这段）

1. **适配器不改 Home，只用 `Home` 接口**：`send(key, text, {source, external, msgId, mode})` + 订阅 `turn-done`。`connectGateway()` 返回的对象和进程内的 Home 是同一个接口，所以每个适配器写成 `(home: Home) => 处理函数`，挂在网关进程里能用，单独起一个进程连网关也能用。
2. **网关要先补三样，适配器才能放心接**：
   - HTTP 和 WebSocket 共用一个端口；
   - 每个客户端一个令牌，令牌带角色和范围；
   - 事件按范围过滤。

   现在的问题是：只有一个口令，拿到就是主人，**所有客户端都收到所有事件**，主人私聊的内容也会推给它们。
3. **谁调进来，算哪个信任域**，这是唯一要定的事。其他都是格式转换。见下面 §0 的表。
4. 顺序：网关底座 → Webhook → OpenAI → MCP → PWA（带配对）→ 推送 → ACP / A2A → Tauri → Expo。理由和规模见文末。

## 0. 共同底座

### 现在的网关（`packages/home/src/gateway.ts`）

- 只有 WebSocket。第一帧 `hello{token}`，用 `timingSafeEqual` 比对。
- 客户端能发：`send`、`answer`、`abort`、`new-persona`。
- 服务端推：`ready`、`home{event}`（每个事件都推给每个客户端）、`reply`。
- 没有角色。key 里的 `trust` 由客户端自己填，网关照单全收。

### 各种调用方的信任对照（建议）

| 调用方 | 线（thread） | trust | source | external | 认证 |
|---|---|---|---|---|---|
| 终端 / 主人的 PWA / 主人的手机 App | owner-dm | owner | owner | 否 | 设备令牌（角色 owner） |
| MCP（Claude Code、Cursor 在主人电脑上调） | `mcp-<客户端名>` | owner | `event` | **是** | 范围令牌（adapter:mcp） |
| ACP（编辑器） | `acp-<会话>` | owner | `event` | **是** | 同上（stdio 进程自带令牌） |
| OpenAI 兼容：主人自己用的前端（Open WebUI 等） | `openai-<key名>-<user>` | owner | owner | 否 | API key（绑主人） |
| OpenAI 兼容：第三方平台替别人调 | `openai-<key名>-<user>` | **visitor** `openai:<key名>:<user>` | channel | 是 | API key（绑访客） |
| Webhook（GitHub、IFTTT、家里的设备） | 目标分身的 owner-dm（和定时任务一样） | owner | `event` | **是** | 每个 hook 一个密钥或 HMAC |
| A2A 别的 Agent | `a2a-<peer>-<contextId>` | **visitor** `a2a:<peer>` | channel | 是 | 每个对端一个令牌 |
| 设备节点（手机） | 不发消息，只提供工具 | — | — | 工具结果算外部内容 | 设备令牌（角色 node） |

理由：
- **MCP / ACP 算主人域，但要沾染**。调用方是主人自己的 Agent，所以应该能用主人的记忆（问"我的车牌"要答得上）。但这个 Agent 可能刚读过一个恶意仓库，所以这一轮的对外动作都要主人批：用第 3 块现成的"沾了外部内容就收紧"规则，不用新写机制。
  - `source` 不用 owner，有两个原因：压缩时只保留主人原话（第 4 块）；插话只认 owner。
  - 主人如果嫌麻烦，可以给这把令牌开 `asOwner: true`，按主人原话算。默认关。
- **OpenAI 兼容的令牌必须写明是"主人"还是"访客"**。OpenClaw 的文档原话：这个接口的令牌"等于主人/运营者凭证"，只能放在本机或 tailnet。我们要比它细，因为"别的平台把分身当模型调"多数是替别人调，这种情况必须进访客域（访客的档案最严、不能放宽，§5.5）。
- **A2A 对端永远是访客**。Hermes 也是这样：对端发来的话当不可信输入处理，对端不能用斜杠命令。
- **Webhook 等同于"外部事件"**。`InboxSource` 里已经有 `event`，`createChannel` 的规则也已经是"这一轮只有定时任务 / 分身来信 / 事件就推给主人"。所以 webhook 进主人私聊线，结果自动推到主人手机，**一行推送代码都不用写**。

### 网关要补的（第 11 块的第一步，约 300 行）

1. **HTTP 同端口**：`http.createServer` 处理 `/v1/*`、`/hooks/*`、`/.well-known/agent-card.json`、`/a2a`、`/push/*` 和 PWA 静态文件；`upgrade` 交给 `WebSocketServer({ noServer: true })`。原因：Tailscale Serve 只代理一个端口；PWA 和 WS 同源，就不用处理 CORS。
2. **客户端令牌表** `data/clients.json`：
   - 每条记录：`{name, hash(sha256), role: "owner"|"adapter"|"node", scope?: {threadPrefix, trust: "owner"|"visitor", asOwner?}, created, lastSeen}`。
   - 令牌只存哈希、用常量时间比较（pi p4 的 `sign-ins.ts` 就是这么做的）。
   - 原来的 `gateway.token` 当作一条 owner 记录，终端和各渠道不用改。
3. **按角色校验**（在 `handle()` 里）：
   - adapter 只能 `send` 到自己 `threadPrefix` 下的线，trust 由网关按 scope 填，不信客户端送来的；
   - adapter 不能 `answer`（不能自己批自己的审批，见 §1 的坑）、不能 `new-persona`；
   - node 只能发 `invoke-result` 和 `commands`。
4. **事件过滤**：
   - owner 收全部事件；
   - adapter 只收 key 落在自己前缀下的 `event` / `delta` / `turn-done`；
   - 有审批时，adapter 只收到"在等主人批"这一条通知，不带参数。
5. **读接口**（给 PWA 用）：`threads`、`history{key, before?, limit}`（从日志读，只读）、`spend`（依赖第 10 块"花费从日志算"）。
---

## 1. MCP（把分身当工具给 Claude Code / Cursor）

**参考**：
- **OpenClaw**：`src/mcp/channel-server.ts`（296 行）、`channel-bridge.ts`；文档 `docs/cli/mcp/serve.md`。`openclaw mcp serve` 是一个 **stdio 进程**，由 MCP 客户端拉起，再用 WebSocket 连网关。和我们的渠道进程是同一个模式。暴露的工具：`conversations_list`、`conversation_get`、`messages_read`、`events_poll`、`events_wait`、`messages_send`、`permissions_list_open`、`permissions_respond`。事件队列只保存在内存、有上限。游标落在已丢弃的范围时返回 `gap`，客户端用 `messages_read` 补读。Claude Code 专用：声明 `experimental["claude/channel"]` 能力后，可以推 `notifications/claude/channel`（新消息直接推进 Claude Code）。依赖：已换到 v2 分包 `@modelcontextprotocol/server` 2.4.0。
- **Hermes**：以前内置 `hermes mcp serve`，后来挪成插件 `mcp-serve`（`website/docs/user-guide/features/mcp.md:1103`）。能力和 OpenClaw 一样：列会话、读消息、等新消息、跨平台发消息。

**Retinuum 最小设计**：
- 新建 `apps/mcp`，命令 `pnpm mcp`，stdio，用 adapter 令牌连网关。
- 工具只给三个：
  - `ask({persona?, text})`：投到 `mcp-<name>` 线，`msgId = mcp:<uuid>`，`mode: followUp`。等 `msgIds` 里包含这个 msgId 的 `turn-done`，返回 `text`；有 `files` 就附上路径。
  - `personas()`。
  - `wait({ticket})`：配合下面"超时"那条用。
- 不暴露对话列表、主人私聊历史、审批。我们要的是"让 Agent 问我的助理"，不是"让 Agent 代我收发所有渠道"。后者会把主人域整体交给一个可能被注入的 Agent。
- 传输：**先只做 stdio**，Claude Code 和 Cursor 都支持。远程的 Streamable HTTP 以后在网关的 `/mcp` 上用 `@modelcontextprotocol/node` 挂，Bearer 用 adapter 令牌。claude.ai 这类网页连接器要 OAuth，不做。

**坑**：
- **不能让调用方自己批审批**。OpenClaw 的 MCP 桥有 `permissions_respond`：沾染后要主人批的动作，会被发起它的那个 Agent 自己批掉。我们的审批只留在主人的渠道和 PWA。
- **超时**：很多 MCP 客户端的工具调用超时在一两分钟以内，分身一轮可能跑好几分钟。做法：
  - 发 progress 通知（客户端支持"有进度就续期"时有用）；
  - 超过约 50 秒返回 `{pending: ticket}`，让调用方再调 `wait(ticket)`。
- **并发**：同一条线上两个 `ask` 会被收件箱的 500 毫秒窗口合成一轮，两边拿到同一段回复（见 §13）。所以每个 MCP 进程串行处理。
- **stdout 只放协议数据**，日志写到 stderr。DSH 和 pi 的文档都特意强调了这一点。
- 客户端断开后，桥进程要退出，并清理它起的子进程（OpenClaw CHANGELOG：stdio 子进程按进程树清理，不留僵尸）。

## 2. OpenAI 兼容接口（`/v1/chat/completions`）

**参考**：
- **OpenClaw**：`src/gateway/openai-http.ts`（634 行）；文档 `docs/gateway/openai-http-api.md`。**默认关**，和网关同一个端口。`model` 字段用来选 agent：`openclaw`、`openclaw/<agentId>`。`/v1/models` 只列出 agent，不列底层模型。默认**每个请求一个新会话**。带了 OpenAI 的 `user` 字段时，按它派生出固定的会话。`messages` 的处理（`buildAgentPrompt`）：system 和 developer 合成额外系统提示；前面的消息压成"历史上下文"文字；最后一条 user 当本轮输入。流式用 SSE，最后发 `[DONE]`；失败时发 error 对象再发 `[DONE]`。**客户端断开就取消这一轮。**；请求体上限 20MB，读请求体限时 60 秒；认证失败太多次返回 429 + `Retry-After`。支持客户端自带 `tools`。这个我们不做。
- **Hermes**：`gateway/platforms/api_server.py`、`api_server_openai_routes.py`；文档 `features/api-server.md`。没设 `API_SERVER_KEY` 就拒绝启动。默认无状态（每次请求带完整 `messages`）；带 `X-Hermes-Session-Id` 时历史从会话里取。`Idempotency-Key`：同一个 key 只执行一次；同一个 key 内容不同时返回 409 冲突。同一个会话正在跑时，新请求返回 409。

**Retinuum 最小设计**（网关进程内，约 300 行）：
- 接口：`POST /v1/chat/completions`、`GET /v1/models`（列出分身：`retinuum/<persona>`）。
- 认证：`Authorization: Bearer <api key>`。key 也放在 `clients.json` 里，`role: adapter`，scope 写明 trust 是 owner 还是 visitor（见 §0）。
- 线：`openai-<key名>-<user 或 default>`。**只用最后一条 user 消息**；前面的历史以线里自己的日志为准。前端"编辑重发"时历史对不上，这一点写进文档说明。
- `msgId = openai:<Idempotency-Key 或 uuid>`：
  - 重试时 `send` 返回 false（见过这个 msgId），就去 `recentTurns()` 里找对应的 `turn-done`，直接返回。
  - 还在跑就等它跑完。
- 流式：把这条线的 `delta` 转成 `chat.completion.chunk`；`turn-done` 时发最终块和 `[DONE]`。
  - 注意：`delta` 包含"我先查一下"这类中途文字，而 `turn-done.text` 只取最后一段。两种处理办法：流式时照发中途文字（OpenClaw 也这样）；或者流式只在最后一次性发 `turn-done.text`。建议后者，和渠道的行为一致。
- 客户端断开：只有这条线是本次请求独占的时候才 `abort`，并且在 visitor 线上做。主人域的线上不 abort，免得一个前端断网就把主人的活停掉。
- 不支持 `tools`、`tool_choice`：返回 400。分身用自己的工具。

**坑**：
- 令牌等于主人：OpenClaw 明说"别放公网"。我们靠 scope 把第三方平台限制在访客域。
- 同一条线并发：返回 409，不排队。原因是收件箱会把排队的请求合成一轮，两个请求会拿到同一个答案。
- 主人域的线收到 owner 消息时，**默认会插话**进正在跑的那一轮。所以要显式传 `mode: "followUp"`。
- OpenClaw 修过的：OAuth 刷新失败后，OpenAI 接口一直失败到重启。我们的 pi-ai 凭证刷新也要确认没有这个问题。

## 3. Webhook（外部系统推事件，唤醒分身）

**参考**：
- **OpenClaw**：文档 `docs/gateway/config-hooks.md`、`docs/automation/cron-jobs/webhooks.md`。接口：`POST /hooks/wake`、`/hooks/agent`、`/hooks/<name>`（按 mapping 转换）。认证：`Authorization: Bearer` 或 `x-openclaw-token`。**放在 query 里的 token 直接返回 400**；60 秒内失败 20 次返回 429；**loopback 也不豁免**。hook 令牌必须和网关令牌不同：两者相同时启动告警，审计报严重问题。请求体 1MiB，读请求体 30 秒。返回 200 只表示"收下了"，不表示"做完了"（CHANGELOG：没有执行容量时拒绝，让对方重试）。去重：依次看 `Idempotency-Key`、`X-OpenClaw-Idempotency-Key`、payload 里的 `idempotencyKey`。外部内容默认包框；有一个危险开关 `allowUnsafeExternalContent` 可以关掉。文档原话：**"hook 令牌只是入口凭证，不是发件人身份"**。
- **Hermes**：`gateway/platforms/webhook*.py`；文档 `messaging/webhooks.md`。每条路由单独配 HMAC 密钥，支持 GitHub `X-Hub-Signature-256`、GitLab token、generic（Standard Webhooks：带时间戳的签名）三种签名。`events` 过滤事件类型，`filters` 过滤 payload。`deliver_only`：不调模型，按模板直接转发（零成本）。CHANGELOG 修过：模板里引用 `{{headers.X-GitHub-Event}}` 这种大小写混合的头名，渲染出空值。

**Retinuum 最小设计**（约 150 行）：
- 配置 `data/hooks.json`：`[{name, persona, secret, signature: "bearer"|"github"|"standard", events?}]`。
- 接口 `POST /hooks/<name>`：
  1. 校验：先查大小（64KB 起）；再验签，用原始字节，常量时间比较；`standard` 方案再检查时间戳在 5 分钟以内，防重放。
  2. 投递：`home.send(ownerDm(persona), 文字, {source: "event", external: true, msgId})`。
     - 文字 = `webhook <name>` + 事件类型 + JSON 原文。**不做模板**：模型自己能读 JSON，模板是策略，不归框架管。
     - `msgId = hook:<name>:<X-GitHub-Delivery | Idempotency-Key | sha256(body)>`。
  3. **落盘后返回 202**（`send` 本来就是落盘后才返回）。
- 回复：`turn-done` 只包含 event 来源时，渠道层已经会推给主人。不用新代码。

**坑**：
- 签名必须用原始字节算：先 `JSON.parse` 再序列化，字节会变，签名就对不上。
- 去重要持久化：GitHub 会重投。我们的收件箱去重已经是全日志、永久的。
- 不接受 query 里的 token：会出现在代理日志和 Referer 里。
- 外部内容沾染这一轮：webhook 让分身"顺手执行"任何对外动作都要主人批。这是想要的效果。

## 4. ACP（Agent Client Protocol，编辑器接入）

**参考**：
- **DSH**：`refs/deepseek-harness/packages/acp/acp/src/`（index 529 行、session 536 行、updates 111 行、content 237 行、mcp 143 行），依赖 `@agentclientprotocol/sdk` 1.4.0。stdio 上用 `ndJsonStream`，写法是 `createAcpAgentApp().onRequest(methods.agent.session.prompt, …)`。实现了：`initialize`、`authenticate`（直接返回成功，不做认证）、`session/new|list|resume|close|prompt|cancel|set_config_option`、`session/update`、`session/request_permission`。每个会话同一时间只有一个 prompt。**没做**：`session/load`（回放）、fork、mode、终端、客户端文件系统、elicitation。
- **OpenClaw**：`docs/cli/acp.md`，依赖 `@agentclientprotocol/sdk` 2.1.0。`openclaw acp` 是 stdio 桥，用 WebSocket 连网关，ACP 会话对应网关的会话键。每次默认新开一个独立会话 `acp-bridge:<uuid>`；多个 ACP 客户端共用一个会话时，事件和取消的路由"尽力而为"。审批只转发当前 prompt 的，通过 `session/request_permission`。每个会话的 `mcpServers`：直接拒绝。已知限制：ACP v1 不能撤回已显示的文字，所以只追加。CHANGELOG 修过：6 分钟的回复看门狗在工具还在流式输出时把回复截断；多行纠正丢了换行；prompt 同时投递到外部渠道时挂住。
- **Hermes**：`acp_adapter/`（`permissions.py`、`edit_approval.py`、`session.py` 等）；编辑器提供的 MCP 服务器挂到会话上。

**Retinuum 最小设计**（`apps/acp`，约 400 行）：

| ACP | 做法 |
|---|---|
| `initialize` | 只声明 text，不声明图片 |
| `session/new` | 线 `acp-<uuid>`，主人域，`source: event, external: true`；cwd 记下来，但不改工作目录 |
| `session/prompt` | send，等 `turn-done` |
| `delta` | `agent_message_chunk` |
| `tool/call` / `tool/result` | `tool_call` / `tool_call_update` |
| `session/cancel` | `abort` |
| 这条线上的审批 | `session/request_permission` 转给编辑器，答案回 `answer`；同时照常发到主人渠道，谁先答算谁 |

`mcpServers`、`fs/*`、`terminal/*`、`load`：拒绝，或者不声明这些能力。

**坑**：
- **SDK 变动大**：DSH 用 1.4，OpenClaw 用 2.1，npm 上已经是 2.15.0。2.x 还把 `@modelcontextprotocol/server ^2.4` 列成 peer 依赖。版本要钉死。
- **编辑器里的审批是例外**：ACP 的审批会弹在编辑器里，而编辑器就是主人本人在操作，所以可以让编辑器答。这一点和 MCP 不同。
- **ACP 本来是给写代码的 Agent 用的**，私人助理在编辑器里的价值有限，放在后面做。

## 5. A2A（Agent 之间对话）

**参考**：
- **Hermes**：文档 `messaging/a2a.md`，入站出站都做了。入站：`GET /.well-known/agent-card.json`；`POST /` 走 JSON-RPC 2.0：`SendMessage`、`SendStreamingMessage`（SSE）、`GetTask`、`CancelTask`、推送配置（回调用 HMAC 签名）。`contextId` 对应会话。安全：
    - **没有令牌时只听 127.0.0.1**，并且拒绝浏览器发起的 POST（看 Origin、Sec-Fetch-Site）；
    - 每个对端一个令牌 `A2A_PEER_TOKENS=name:tok`；每个身份每分钟 60 次；
    - 入站文字当不可信输入；出站回复里像密钥的字符串打码；
    - 对端的 Agent Card 签名可以选择校验（JWKS）。
  - 出站：`a2a_call`、`a2a_discover` 等工具。
- OpenClaw、DSH、pi：没有 A2A。

**Retinuum 最小设计**（约 300 行，先只做入站）：
- Agent Card：名字和技能列表。只写分身的名字和一句话简介，**不列工具**。
- `SendMessage`（阻塞式）：线 `a2a-<peer>-<contextId>`，trust `visitor a2a:<peer>`，`source: channel, external: true`，`msgId = a2a:<peer>:<messageId>`。
- `GetTask`：从 `recentTurns()` 查。
- 先不做 streaming 和 push 回调。
- 出站（分身调别的 Agent）以后做成一个 outbound 工具 `a2a_call`，结果算外部内容。
- HXA 渠道已经是"Agent 之间的消息网络"，A2A 的入站可以参照它的做法：没有主人，不回"只服务主人"。

**坑**：
- `@a2a-js/sdk` 1.3.0（实现 spec v1.0；Apache-2.0）的服务端要 Express（peer 依赖），gRPC 是可选的。我们只要 JSON-RPC 的 `SendMessage` + `GetTask`，**手写一百多行比引入 Express 薄**。类型可以从 SDK 里只引 type。
- 对端令牌和其他令牌分开，各自能吊销。
---

## 6. PWA 网页控制台

**参考**：
- **OpenClaw Control UI**：Vite，由网关托管；文档 `docs/web/control-ui*.md`。新浏览器第一次连上要配对（`1008 pairing required`），主人在 CLI 或"设备"页里批准。本机 loopback、而且没有代理头的连接，口令对了就自动批准。每个浏览器配置文件有一个设备 id；清掉浏览器数据就要重新配对。明文 HTTP 也能用：设备签名用纯 JS 的 Ed25519，不依赖 WebCrypto 的安全上下文。但仍然建议 HTTPS（Tailscale Serve）。审批页 `/approve/<id>` 走和控制台一样的认证，**URL 里不放凭证**。
- **pi p4 sign-in**：`refs/pi/apps/p4/plugins/sign-in/owner.ts`、`sign-ins.ts`。主人链接：一次性、10 分钟有效，令牌放在 URL 的 `#` 后面（不会发给服务器、不进日志）。页面把令牌 POST 给服务器，换成长期 token。token 用 Bearer 发，或者放在 WebSocket 子协议 `p4.token.<t>` 里（服务端只回第一个子协议，token 不会被回显）。**不用 cookie**。只存 SHA-256 哈希、常量时间比较；400 天不用自动作废；吊销后立刻断开这个 token 的所有连接。
- **Hermes**：`refs/hermes/web/`（Vite + React），页面很多（Chat、Sessions、Logs、Cron、Pairing、Webhooks、Mcp…）。默认 `127.0.0.1:9119`；绑到公网地址时必须有认证（老的 `--insecure` 已经改成不起作用）。

**Retinuum 最小设计**：
- `apps/console`：Vite + Preact（或不用框架），build 出来的静态文件由网关在 `/` 提供。
- 五个页面：
  - 对话：主人私聊，可选分身；
  - 审批：`pending` 列表加三个按钮；
  - 花费；
  - 分身：列表、新建；
  - 日志：`history` 只读，能看到事件和工具调用。
- 认证照搬 pi：
  - `pnpm gateway pair --name iphone` 打印一次性链接和二维码，形如 `https://<主机>/pair#<t>`，10 分钟、只能用一次；
  - 页面拿到 `#t` 后 POST `/pair`，换成一把 owner 设备令牌，存在 localStorage；
  - WebSocket 继续用现在的 `hello{token}` 第一帧，**token 不放进 URL**；
  - 吊销：`pnpm gateway devices revoke <name>`，同时断开这把令牌的连接。
- 不做 OpenClaw 那套挑战签名、Ed25519 设备身份。那是为多运营者、共享口令设计的；我们是一人一机加 HTTPS，Bearer 设备令牌就够了。

**坑**：
- Service Worker 和 Push 都要求安全上下文（HTTPS 或 localhost）。手机必须走 Tailscale Serve 的 https。
- 刷新时 SW 缓存了旧版前端，可能和新网关协议对不上（OpenClaw 的"Protocol mismatch"要硬刷新）。做法：`ready` 里带协议版本，不匹配时提示刷新；SW 只缓存带 hash 的静态资源。
- 渲染消息时 HTML 必须转义（模型输出、群成员的话都可能带标签）。加 CSP：`default-src 'self'`；不能被 frame 嵌入。
- 断线重连：重连后用 `ready` 里的 `pending` 和 `recent` 补齐，和终端现在的做法一样。

## 7. 推送：Web Push + ntfy

**参考**：
- **OpenClaw Web Push**：`src/gateway/approval-web-push.ts`；文档 `docs/web/notifications.md`。用 `web-push` 3.6.7，网关直接发给浏览器厂商的推送服务。**推送里只放泛化文案**（"需要你确认""任务完成"），命令、路径、提示词都不放；点开进入要登录的 `/approve/<id>`。iPhone 必须先"添加到主屏幕"，并且从主屏幕打开，才能订阅。一个 SW 注册只能用一个 VAPID key；多个网关共用一个 PWA 时，必须共用 VAPID。CHANGELOG 修过：
    - VAPID subject 默认用 localhost 邮箱，被 Apple 拒（#831）；
    - 正在看这条会话的设备也弹横幅；
    - 权限被撤销后，挂着的订阅变更仍然生效。
- **Hermes ntfy**：文档 `messaging/ntfy.md`。**话题名就是身份**。谁知道话题名谁就能和 Agent 对话；`title` 字段由发送方随便填，不能用来鉴权。想当成真正的边界，有三种办法：自建 ntfy 加 ACL、ntfy.sh 的保留话题加 token、用一个很长的随机话题名。

**Retinuum 最小设计**：
- **ntfy 做成一个只发不收的渠道** `apps/ntfy`（约 80 行）：
  - 用 `createChannel`，只实现 `toOwner` 和 `approvalCard`；`approvalCard` 只发"需要你确认 #n"加一个点开的链接（指向 PWA 的审批页）。
  - **不订阅话题收消息**，免得"知道话题就能当主人"。
  - 什么时候推，由公共渠道层的现成逻辑决定。几个渠道同时开时，按 `<渠道>_PUSH=0` 的惯例只留一个推。
- **Web Push**（约 250 行）：
  - 网关提供 `GET /push/key`（VAPID 公钥）和 `POST /push/subscribe`（要 owner 设备令牌；订阅绑定设备名，存 `data/push.json`）。
  - 发送端同样是一个只发不收的"渠道"：可以在网关进程里，也可以单独一个进程。
  - 发送返回 404 或 410 时删掉这条订阅。
  - VAPID 密钥第一次运行时生成，存进 vault，权限 600；subject 用 `mailto:` 加主人的邮箱，或者 https 地址，**不能用 localhost**。

**坑**：
- 推送内容会经过苹果、谷歌、Mozilla 的服务器（Web Push 有加密，ntfy.sh 默认明文）。所以文案一律泛化。
- "等你批"和"任务完成"要不要分开推、要不要延迟推，参考 Grok Bot：等回复约 3 分钟后才推手机；任务完成不推手机。这是策略，放到第 13 块。

## 8. 远程访问：Tailscale Serve / TLS

**参考**：
- **OpenClaw**：`docs/gateway/tailscale.md`、`src/gateway/ingress-attribution.ts`。网关只听 loopback，`tailscale serve` 提供 HTTPS 和 MagicDNS 证书。可以选择用 `tailscale-user-login` 头做身份，但**必须用 `tailscale whois <x-forwarded-for>` 核对**（CHANGELOG："validating identity via local tailscaled before trusting headers"）。Funnel（公网）强制要求密码。有一次修复：误把 tailnet 客户端当成直连的本机客户端。

**Retinuum 做法**：**不写代码**。

- 文档里写一行：`tailscale serve --bg --https=443 http://127.0.0.1:7421`。
- 网关继续只听 127.0.0.1。
- **不信任 Tailscale 身份头**：所有请求照样要设备令牌，省掉 whois 核对这一整类风险。
- 坑：经过 Serve 代理后，所有请求在网关看来都来自 127.0.0.1。**以后不能加"本机来的免令牌"这种规则**（OpenClaw 为了区分本机和代理，单独写了一套判断）。
- 不用 Tailscale 的情况：用 Caddy 之类反代做 TLS，规则一样。**不做 Funnel / 公网**；以后真要开，只开 `/hooks/*`。

## 9. Tauri 桌面壳

- **参考**：OpenClaw `apps/linux/`（Tauri v2，Linux 和 Windows；mac 上叫 OpenClaw-Tauri）。功能：发现网关、托盘常驻、快速对话窗口，内嵌的就是网关的 Control UI。
- **最小设计**：
  - Tauri v2 壳加载 `https://<网关>/`，加托盘图标和一个全局快捷键（打开快速对话）；
  - 用系统通知代替 Web Push（桌面端由 WebSocket 事件触发）。
  - 约 100 行 Rust/配置，加上打包和签名。
- **坑**：
  - 远程页面默认不能调 Tauri IPC。要调的话，只给最小的 capability（通知、托盘），不要放开 shell 和 fs。
  - 令牌存系统钥匙串，不放 localStorage。

## 10. Expo 手机 App + 设备节点 + APNs

**参考**：OpenClaw `apps/ios`（SwiftUI）、`apps/android`（Kotlin）；文档 `docs/nodes/*`、`docs/platforms/ios.md`、`docs/gateway/pairing.md`。

- **角色 node**：连接时声明 `caps`、`commands`、`permissions`。网关把这些当成"声明"，按服务端白名单执行。**能力审批**：第一次出现、或者范围扩大的能力，要主人批准；批准前一个命令都不能用。这类审批不过期，重启后还在。设备配对本身的请求 5 分钟过期。危险命令（`sms.send`、`sms.search` 等）默认关，要网关侧显式打开。相机必须在前台才能用，否则返回 `NODE_BACKGROUND_UNAVAILABLE`。通过 `node.invoke` 调用。
- **配对**：一个 setup code 里带网关地址、10 分钟一次性的 bootstrap token、证书指纹。bootstrap token 和配对后得到的设备凭证是两回事：链接过期不等于设备被吊销。
- **APNs**：上架版走 OpenClaw 自建的中继（App Attest 加 StoreKit 证明），网关拿不到原始 APNs token；；自己编译的版本，网关直接连 APNs；；静默推送唤醒后，App 短暂重连，补发离线发件箱（最多 8 秒）。CHANGELOG 修过：中继响应体太大把内存撑爆；没注册的节点留下唤醒节流记录。
- **反面例子**：Android 的 `GATEWAY_AUTH_POLICY.md` 光讲凭证优先级（显式口令、bootstrap、存下的设备令牌、重试时自动提升）就一大张表。**这就是我们要避开的复杂度**。

**Retinuum 最小设计**（最后做）：
- **Expo / React Native**，复用 `connectGateway` 的协议类型（纯 TS，不依赖 node）。
- 配对：和 PWA 一样，扫二维码拿到一次性链接，换成 owner 设备令牌，存 SecureStore。
- **设备节点**是同一条连接，多一个角色：
  1. 连上后发 `{type: "commands", list: [{name, description, schema, dangerous?}]}`。
  2. 网关把新出现的命令列成一张审批卡（复用审批编号），主人批准后才生效，存 `data/nodes.json`。
  3. 生效的命令作为 `device_<node>_<cmd>` 工具，**只给主人域的线**。工具结果算外部内容（短信、通讯录都是外人写的），命令本身标 `outbound`。
  4. 调用：网关发 `{type: "invoke", id, cmd, args}`，App 回 `{type: "invoke-result", id, ok, result}`，带超时。设备不在线就返回"设备不在线"。
- **APNs 直连**（约 150 行）：用 node 自带的 `http2` 加 ES256 JWT（.p8 key 放 vault），不经第三方。不用 Expo 推送服务：会经过 exp.host，多一个第三方。推送文案泛化。
- **锁屏审批**：
  - 通知 category 带"允许 / 拒绝"两个 action，**"允许"设成要求解锁（authenticationRequired）**；
  - App 在后台用设备令牌调 `answer`；
  - 服务端照常校验编号还在等，避免重复答。
---

## 11. npm SDK 现状（12-19 `npm view`）

| 包 | 版本 | 许可 | 依赖 / 备注 |
|---|---|---|---|
| `@modelcontextprotocol/server` | 2.6.0 | Apache-2.0 | v2 稳定线，对应 2026-07-28 版 MCP spec；依赖 zod ^4.2、@opentelemetry/api、core。**推荐** |
| `@modelcontextprotocol/node` | 2.1.3 | Apache-2.0 | Node 的 HTTP（Streamable HTTP）传输，依赖 hono。只在做远程 MCP 时引入 |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT | v1 单包，依赖多（express、hono、cors、jose、ajv、express-rate-limit…）。不用 |
| `@agentclientprotocol/sdk` | 2.15.0 | Apache-2.0 | peer 依赖 zod、`@modelcontextprotocol/server ^2.4`。DSH 用 1.4.0，OpenClaw 用 2.1.0，API 有变化，**钉死版本** |
| `@a2a-js/sdk` | 1.3.0（2026-09） | Apache-2.0 | spec v1.0，三种传输（JSON-RPC、REST、gRPC），兼容 v0.3；服务端要 Express（peer）。建议只引类型、手写 |
| `web-push` | 4.0.0（2026-11） | **MPL-2.0** | 依赖 jws、asn1.js、http_ece、https-proxy-agent。OpenClaw 还停在 3.6.7。MPL 是文件级 copyleft，直接用没问题；嫌重的话，用 node:crypto 手写 VAPID + aes128gcm 约 150 行 |

另外：Retinuum 现在没有 zod，网关协议是手写校验。引入 MCP v2 或 ACP 就会把 zod 4 带进来，但**只在 `apps/mcp`、`apps/acp` 里用**，核心包不引。

## 12. 共性的坑（和我们的收件箱、循环有关）

1. **合并窗口**：同一条线 500 毫秒内来的多件会合成一轮，`turn-done.msgIds` 里有好几个 id，几个调用方拿到同一段回复。
   - HTTP / MCP / A2A 一律"一个请求一条线"，或者同一条线串行处理（忙时返回 409）。
   - **不要把适配器的消息投进主人私聊**，不然会和终端、飞书的消息合在一起。webhook 例外：它本来就该和定时任务一样进主人私聊。
2. **插话**：source 是 owner 的消息默认插进正在跑的那一轮，回复会落到别人的轮里。适配器一律用 `mode: "followUp"`。
3. **等回复要靠 msgId，不能靠"下一个 turn-done"**：中间可能有定时任务的轮。按 `msgIds.includes(myId)` 匹配。
4. **重启**：网关重启时，在等回复的 HTTP 请求直接断掉。客户端带同一个 Idempotency-Key 重试时，靠收件箱去重（`send` 返回 false），再去 `recentTurns`（会存盘）里找结果，就能续上，不会重复执行。
5. **长任务**：MCP、OpenAI 的客户端多半有一两分钟的超时。要么返回 ticket 让对方轮询，要么流式发心跳（SSE 注释行 `: ping`）。OpenClaw 修过"看门狗把还在流式输出的回复截断"。
6. **文件**：`turn-done.files` 是本机的绝对路径。
   - OpenAI 和 A2A 的调用方拿不到本机路径：要么不支持，要么做成带签名、限时的 `/files/<token>` 下载。
   - 访客域**默认不给下载**（参照 WorkTool："谁拿到链接谁能下"）。
7. **令牌种类分开**：网关、hook、A2A 对端、API key 各自一把，各自吊销。OpenClaw 对复用令牌报严重问题。
8. **认证失败限流**：每个 IP 或身份 60 秒内失败 20 次返回 429，**loopback 不豁免**（经过 Serve 之后所有请求都显示为 loopback）。

## 13. 建议顺序和规模

| # | 做什么 | 规模（不含测试） | 依赖 |
|---|---|---|---|
| 1 | 网关底座：HTTP 同端口、`clients.json` 角色和范围、事件过滤、读接口（threads / history）、认证失败限流 | ~300 行 | 无 |
| 2 | Webhook `/hooks/<name>`（bearer / github / standard 签名） | ~150 行 | 1 |
| 3 | OpenAI 兼容（非流式 + SSE，Idempotency-Key，409） | ~300 行 | 1 |
| 4 | MCP stdio 桥 `apps/mcp`（ask / personas / wait） | ~200 行 | 1；`@modelcontextprotocol/server` |
| 5 | 配对（一次性链接 → 设备令牌）+ PWA 控制台（对话、审批、分身、日志；花费等第 10 块） | 配对 ~150 行，前端 ~1500–2500 行 | 1 |
| 6 | 推送：ntfy 只发渠道 ~80 行；Web Push ~250 行 | 小 | 5（审批页链接） |
| 7 | Tailscale Serve 文档 | ~0 行 | 5 |
| 8 | ACP 桥 `apps/acp` | ~400 行 | 1；`@agentclientprotocol/sdk` |
| 9 | A2A 入站（手写 JSON-RPC：SendMessage / GetTask） | ~300 行 | 1 |
| 10 | Tauri 壳（托盘、快捷键、系统通知） | ~100 行 + 打包签名 | 5 |
| 11 | Expo App + 设备节点（commands / invoke / 能力审批）+ APNs 直连 + 锁屏审批 | App ~3000 行；网关侧 ~400 行 | 5、6 |

为什么这个顺序：
- **1 是所有后续的前提**：现在一把口令就等于主人、所有事件广播给所有客户端。先接任何对外协议都会漏。
- **2、3、4 最小、最常用**：GitHub / IFTTT 唤醒分身、Open WebUI、Claude Code 调助理，而且都复用 `turn-done`，不用改 Home。
- **5、6 是 `clients.md` 原来定的主路线**（PWA + Tailscale + ntfy）。
- **8、9 价值低**：ACP 面向写代码的 Agent，A2A 生态还早，放后面。
- **11 最大**：等真需要手机传感器和锁屏审批时再做（`clients.md` 的结论不变）。

**要 Leo 定的**（列出来，不替他定）：
- (a) MCP / ACP 调用方默认"主人域但沾染"，还是直接算主人原话（`asOwner`）？
- (b) OpenAI 兼容接口要不要支持访客 key？还是只给主人自己的前端用？
- (c) 推送选 ntfy、Web Push，还是两个都要？
- (d) 控制台用 Preact，还是不用框架？
