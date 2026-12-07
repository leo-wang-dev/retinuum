# 第一块 core + loop 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 让一个分身的一条对话线能对话、能调用工具。每一步都先写进事件日志，trace 可以查询，进程崩溃后能接着跑。

**Architecture：** pnpm monorepo，本块建三个包：
- `@retinuum/core`：基础类型、事件日志、trace、对 pi-ai 的薄封装
- `@retinuum/loop`：循环、四道停止闸、崩溃续跑、上下文投影
- `@retinuum/tools-basic`：read、write、edit、bash

模型请求的上下文**每次都从事件日志投影出来**，不另外保存会话。

**Tech Stack：** TypeScript 5、Node 22、pnpm 12、vitest；`@earendil-works/pi-ai@1.8.0`、`@earendil-works/pi-schema@1.8.0`。测试用 pi-ai 的 `fauxProvider` 脚本化模型回复，不花钱，结果确定。

**Spec：** `/Users/elias/code/retinuum/docs/2026-12-04-harness-design.md`（§5.1 core、§5.2 loop、§6 第 1 步）

## Global Constraints

- 仓库根目录 `/Users/elias/code/retinuum`。`refs/` 写进 `.gitignore`，不提交。
- 包名前缀统一用 `@retinuum/`（项目名 Retinuum，12-07 定）。
- **先写日志，再执行**：`tool/call` → `tool/started` → 执行 → `tool/result`。顺序不能乱，日志写失败时不允许执行。
- 每个事件都带 `seq`、`ts`、`persona`、`thread`、`trust`。`turn` 和 `step` 在对应的轮次内才有。
- 原地打转检测：同一个调用（名字和参数都相同）**连续出现 3 次就提示，20 次就停**。
- 输出被截断（`stopReason === "length"`）时，这一条回复里的所有工具调用都判为失败，不执行。
- 预算按钱算，取 pi-ai 的 `usage.cost.total`。按 `timezone` 每天零点重置。每次调用模型前检查，超出就以 `budget` 结束本轮。
- 续跑时遇到"有 `tool/started` 但没有 `tool/result`"的调用：
  - 工具声明了 `idempotent: true` 的，重新执行；
  - 否则补写一条 `isError: true` 的结果，文本固定为：`执行被中断，结果未知，请自行确认后再决定是否重试。`
- 本块**不做**以下内容（会在后续块实现，但本块要先把事件类型定义好）：
  - 压缩 `context/compacted` → 第 4 块
  - 后台运行时文字不自动发出 → 第 2 块 inbox
  - 跨对话线按分身汇总预算 → 第 5 块
  - policy 和沙箱 → 第 3、6 块

## Review Focus

1. 日志最后一行只写了一半（进程在写入时被杀）。期望：读日志时丢掉这半行、记一条警告，前面的事件全部保留；之后新写入的事件 seq 接着递增。归属 Task 1。
2. 模型这一步正在流式输出时进程被杀，日志里只有 `llm/request`，没有 `llm/response`。期望：续跑时重新发起这一步，不重复执行已经完成的工具。归属 Task 8。
3. 主人在工具执行期间插话。期望：插话在这批工具全部跑完之后、下一次调用模型之前进入上下文，并在日志里以 `inbox/received` 出现；进行中的工具不被打断。归属 Task 6。
4. 模型在同一条回复里发起多个工具调用，其中一个抛异常。期望：每个调用都有各自的 `tool/result`，抛异常的那个 `isError: true`；循环继续，不崩溃。归属 Task 5。
5. 预算正好在本轮中途用完。期望：本轮已发出的模型请求和已开始的工具都正常收尾，之后不再发新的模型请求；以 `turn/end {stop:"budget"}` 结束，而且不会丢下一个没有结果的工具调用。归属 Task 7。

---

## 文件结构

```
retinuum/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  vitest.config.ts  .gitignore
  packages/core/src/
    types.ts         信任域、线标识、事件联合类型、StopReason
    event-log.ts     EventLog 接口 + JsonlEventLog
    trace.ts         查询 + 格式化
    llm.ts           LlmClient：pi-ai 的薄封装，产出增量事件和最终消息
    index.ts
  packages/core/bin/trace.ts   命令行：rt-trace <log.jsonl> [--type x] [--turn n]
  packages/loop/src/
    tool.ts          ToolDefinition
    project.ts       从日志投影出 pi-ai 的 Context，重建任意一次请求
    gates.ts         预算、步数、打转检测
    thread.ts        ThreadRunner：循环本体，包括插话、排队、中断
    resume.ts        续跑：扫描日志，补齐未完成的操作
    index.ts
  packages/tools-basic/src/{read,write,edit,bash,index}.ts
  apps/chat/src/main.ts        终端里和一个分身对话的演示程序
```

---

### Task 1：仓库骨架 + 基础类型 + JSONL 事件日志

**Files：**
- Create：根配置文件（package.json、pnpm-workspace.yaml、tsconfig.base.json、vitest.config.ts、.gitignore）、`packages/core/{package.json,src/types.ts,src/event-log.ts,src/index.ts}`
- Test：`packages/core/test/event-log.test.ts`

**Interfaces：**
- Produces：

```ts
type TrustDomain = { kind: "owner" | "group" | "visitor" | "persona"; id: string };
type ThreadKey = { persona: string; thread: string; trust: TrustDomain };
type StopReason = "done" | "budget" | "max_steps" | "loop_detected" | "error" | "aborted";

type EventBody =
  | { type: "inbox/received"; source: "owner" | "schedule" | "event" | "delegate" | "persona" | "approval";
      text: string; external: boolean; mode: "steer" | "followUp" }
  | { type: "context/snapshot"; systemPrompt: string; toolNames: string[] }   // 冻结的前缀，变化时才写
  | { type: "turn/start" }
  | { type: "turn/end"; stop: StopReason; error?: string }
  | { type: "llm/request"; model: string; snapshotSeq: number; upToSeq: number }
  | { type: "llm/response"; message: AssistantMessage }                     // pi-ai 类型
  | { type: "tool/call"; callId: string; name: string; args: unknown }
  | { type: "tool/started"; callId: string }
  | { type: "tool/result"; callId: string; name: string; content: (TextContent | ImageContent)[]; isError: boolean }
  | { type: "budget/charged"; usd: number; inputTokens: number; outputTokens: number; model: string }
  | { type: "notice"; text: string }                                         // 打转提示等由系统注入的话
  | { type: "policy/decision" | "approval/requested" | "approval/answered" | "memory/read"
      | "memory/write" | "context/compacted"; [k: string]: unknown };       // 只占位，后续块细化

type HarnessEvent = EventBody & ThreadKey & { seq: number; ts: string; turn?: number; step?: number };

interface EventLog {
  readonly key: ThreadKey;
  append(body: EventBody, at?: { turn?: number; step?: number }): Promise<HarnessEvent>; // fsync 之后才返回
  readAll(): Promise<HarnessEvent[]>;
  lastSeq(): number;
}
function openJsonlEventLog(path: string, key: ThreadKey): Promise<EventLog>;
```

- [ ] **Step 1：写失败测试** `event-log.test.ts`
  - `appends with increasing seq and survives reopen`：追加 3 条后重新打开，`readAll()` 拿到 seq 为 1、2、3 的三条，再追加一条，它的 seq 是 4。
  - `drops a torn last line`：手动往文件末尾写入 `{"seq":4,"ty`，重新打开后 `readAll().length === 3`，然后 `append` 返回的 seq 是 4。
  - `every event carries thread key`：追加的每一条事件都带有 `persona`、`thread`、`trust`。
- [ ] **Step 2：** 运行 `pnpm vitest run packages/core`。预期：失败，提示模块不存在。
- [ ] **Step 3：实现** `openJsonlEventLog`。用 `fs.promises.open(path,"a")` 打开；每次写一行，写完调用 `handle.sync()`。打开文件时逐行解析：最后一行如果解析失败就丢弃，同时把文件截断到最后一个完整行的结尾；如果中间某一行解析失败，直接抛错，因为那说明日志损坏了。
- [ ] **Step 4：** 运行测试。预期：PASS。
- [ ] **Step 5：** 提交 `git commit -m "feat(core): thread key types and fsync'd JSONL event log"`

### Task 2：trace 查询和命令行

**Files：** Create `packages/core/src/trace.ts`、`packages/core/bin/trace.ts`；Test `packages/core/test/trace.test.ts`

**Interfaces：**
- Consumes：`HarnessEvent`
- Produces：`queryTrace(events: HarnessEvent[], f: { types?: string[]; turn?: number; since?: string }): HarnessEvent[]`；`formatEvent(e: HarnessEvent): string`，格式为单行 `#seq HH:MM:SS t<turn>.s<step> type 摘要`。

- [ ] **Step 1：写失败测试**
  - `filters by type prefix`：`types:["tool/"]` 能取出 call、started、result 三种事件。
  - `filters by turn`：只返回指定轮次的事件。
  - `formatEvent summarizes tool/call`：输出里包含工具名和截断到 80 字符的参数。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。** 命令行读取 jsonl 文件，按 `--type`、`--turn` 过滤后逐行打印。在 `packages/core/package.json` 的 `bin` 里注册 `rt-trace`。
- [ ] **Step 4：** 运行测试，确认 PASS。然后执行 `pnpm rt-trace packages/core/test/fixtures/sample.jsonl --type tool/`，确认能打印出来。
- [ ] **Step 5：** 提交。

### Task 3：LLM 薄封装 + 从日志投影上下文

**Files：** Create `packages/core/src/llm.ts`、`packages/loop/src/project.ts`；Test `packages/loop/test/project.test.ts`

**Interfaces：**
- Produces：

```ts
type LlmDelta = { kind: "text" | "thinking"; delta: string };
interface LlmClient {
  readonly modelId: string;
  call(ctx: Context, opts: { signal?: AbortSignal; onDelta?: (d: LlmDelta) => void }): Promise<AssistantMessage>;
}
function createLlmClient(models: Models, model: Model<Api>): LlmClient;   // 内部调用 models.stream()
function projectContext(events: HarnessEvent[], upToSeq: number, tools: Tool[]): Context;
function rebuildRequest(events: HarnessEvent[], requestSeq: number, tools: Tool[]): Context;
```

投影规则：取 `seq ≤ upToSeq` 范围内最近的一条 `context/snapshot`，用它的 `systemPrompt` 作为 systemPrompt。然后按顺序把事件转成消息：

| 事件 | 转成 |
|---|---|
| `inbox/received` | user 消息 |
| `llm/response` | assistant 消息 |
| `tool/result` | toolResult 消息 |
| `notice` | user 消息，前缀 `[系统提示] ` |

其他事件忽略。

- [ ] **Step 1：写失败测试**（用 `fauxProvider`）
  - `projects inbox, response and tool results in order`：投影出的 messages 中，role 依次是 user、assistant、toolResult、assistant。
  - `rebuildRequest equals what was sent`：用 faux 跑一次真实调用，拦截实际发出的 Context，断言它和 `rebuildRequest(events, requestSeq)` 的结果深相等（timestamp 除外）。
  - `uses latest snapshot before upToSeq`：日志里有两条 snapshot 时，投影只用 upToSeq 之前最近的那一条。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。** 每条消息的 `timestamp` 由事件的 `ts` 转换得到，这样重建出来的内容才能逐字一致。
- [ ] **Step 4：** 运行测试，确认 PASS。
- [ ] **Step 5：** 提交。

### Task 4：工具定义 + 四个基础工具

**Files：** Create `packages/loop/src/tool.ts`、`packages/tools-basic/src/*.ts`；Test `packages/tools-basic/test/tools.test.ts`

**Interfaces：**
- Produces：

```ts
interface ToolContext { cwd: string; signal: AbortSignal; key: ThreadKey }
interface ToolDefinition<A = any> {
  tool: Tool;                    // pi-ai 的 name、description、parameters
  idempotent: boolean;           // 能否安全重跑（续跑时用）
  execute(args: A, ctx: ToolContext): Promise<{ content: (TextContent | ImageContent)[]; isError?: boolean }>;
}
const read: ToolDefinition;   // idempotent: true，参数 {path, offset?, limit?}
const write: ToolDefinition;  // idempotent: false，参数 {path, content}
const edit: ToolDefinition;   // idempotent: false，参数 {path, old_text, new_text}；old_text 必须唯一匹配
const bash: ToolDefinition;   // idempotent: false，参数 {command, timeout_ms?}，默认超时 120000
function basicTools(): ToolDefinition[];
```

- [ ] **Step 1：写失败测试**（在临时目录里进行）
  - write 后再 read，读回的内容一致。
  - edit 时 old_text 不唯一，返回 `isError` 且文件不变。
  - bash 执行 `echo hi` 返回 `hi`。
  - bash 超时返回 `isError`，并且进程已被杀掉。
  - 相对路径都按 `ctx.cwd` 解析。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。** 参数 schema 用 pi-schema 的 `obj`、`str`、`opt`、`num` 构建。bash 用 `child_process.spawn("bash",["-lc",cmd])`；超时或收到 `signal` 时杀掉整个进程组（`detached:true` + `process.kill(-pid)`）。输出超过 30000 字符时只保留头尾，中间标注省略了多少。
- [ ] **Step 4：** 运行测试，确认 PASS。
- [ ] **Step 5：** 提交。

### Task 5：循环本体（无插话、无停止闸）

**Files：** Create `packages/loop/src/thread.ts`；Test `packages/loop/test/thread.test.ts`

**Interfaces：**
- Consumes：`EventLog`、`LlmClient`、`ToolDefinition`、`projectContext`
- Produces：

```ts
interface ThreadConfig {
  log: EventLog; llm: LlmClient; tools: ToolDefinition[]; systemPrompt: string; cwd: string;
  limits?: Partial<Limits>;                    // Task 7 定义
  budget?: BudgetSource;                       // Task 7 定义
}
type ThreadEvent =
  | { type: "delta"; delta: LlmDelta }        // 只推送，不落盘
  | { type: "logged"; event: HarnessEvent }   // 每条事件落盘之后推送
  | { type: "idle" };
interface ThreadRunner {
  send(text: string, opts?: { source?: InboxSource; mode?: "steer" | "followUp"; external?: boolean }): Promise<void>;
  subscribe(fn: (e: ThreadEvent) => void): () => void;
  abort(): void;
  whenIdle(): Promise<StopReason | undefined>;   // 返回最近一轮的停止原因
}
function createThread(cfg: ThreadConfig): Promise<ThreadRunner>;   // 内部先调用 resume（Task 8）
// InboxSource = "owner" | "schedule" | "event" | "delegate" | "persona" | "approval"，在 types.ts 导出（Task 1 补上）
```

**每一轮的事件顺序**：

1. `inbox/received`
2. `turn/start`
3. 首轮或前缀有变化时写 `context/snapshot`
4. 每一步依次写：`llm/request` → `llm/response` → `budget/charged` → 对每个工具调用写 `tool/call`、`tool/started`、`tool/result`
5. 模型不再调用工具时写 `turn/end {stop:"done"}`

同一批工具调用**按顺序串行执行**。并发执行留到以后，因为它会让续跑逻辑复杂很多。

- [ ] **Step 1：写失败测试**（faux）
  - `runs tool then answers`：脚本是"先调用 echo，然后回复文本"；检查日志事件类型序列和上面的顺序完全一致。
  - `logs call before executing`：工具的 execute 内部读取日志，此时最后一条事件是这次调用对应的 `tool/started`。
  - `one failing tool among several`：同一条回复里有 3 个调用，第 2 个抛异常；结果是 3 条 `tool/result`，其中第 2 条 `isError`，最后 `stop:"done"`。
  - `length stop fails all calls`：`stopReason:"length"` 并带 2 个调用；不执行任何工具，写 2 条 `isError` 的结果，然后继续下一步。
  - `unknown tool`：模型调用了不存在的工具，返回 `isError` 结果，文本中列出可用的工具名。
  - `deltas are not logged`：订阅者收到了 delta，但日志里没有任何 delta 事件。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。** 外层是一个 while：只要内存队列非空就处理。内层 while：只要还有工具调用就继续。参数先用 pi-ai 的 `validateToolArguments` 校验，校验失败作为 `isError` 结果返回给模型。
- [ ] **Step 4：** 运行测试，确认 PASS。
- [ ] **Step 5：** 提交。

### Task 6：插话、排队、中断

**Files：** Modify `packages/loop/src/thread.ts`；Test `packages/loop/test/steer.test.ts`

- [ ] **Step 1：写失败测试**
  - `steer lands before next model call`：在工具执行期间调用 `send("改主意", {mode:"steer"})`。期望：工具正常跑完；下一次 `llm/request` 之前出现这条 `inbox/received`；投影出的上下文中，它位于 toolResult 之后。
  - `followUp waits for turn end`：在一轮进行中调用 `send(x,{mode:"followUp"})`。期望：本轮先以 `turn/end` 结束，然后新开一轮处理 x。
  - `idle send starts a turn`：空闲时调用 send，立即开始新的一轮。
  - `abort mid-stream`：在 delta 回调里调用 `abort()`。期望：本轮以 `stop:"aborted"` 结束，日志中有那条被中止的 `llm/response`；之后再 send，可以正常开始新的一轮。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。**
  - 维护两个队列 `steerQ` 和`followQ`。
  - 每次调用模型之前取空 `steerQ`，逐条写成 `inbox/received`。
  - 一轮结束后，如果 `followQ` 非空，就开新的一轮。
  - `abort` 触发当前的 AbortController；正在运行的 bash 由 `ctx.signal` 负责杀掉。
- [ ] **Step 4：** 运行测试，确认 PASS。
- [ ] **Step 5：** 提交。

### Task 7：停止闸（预算、步数、打转检测）

**Files：** Create `packages/loop/src/gates.ts`；Modify `thread.ts`；Test `packages/loop/test/gates.test.ts`

**Interfaces：**
- Produces：

```ts
interface Limits { maxSteps: number; repeatWarn: number; repeatStop: number }  // 默认 {200, 3, 20}；后台 maxSteps 由 inbox 块传入
interface BudgetSource { dailyUsd: number; timezone: string }
function spentToday(events: HarnessEvent[], tz: string, now: Date): number;
function repeatCount(events: HarnessEvent[], name: string, args: unknown): number; // 连续相同调用次数，中间夹了不同调用就清零
```

- [ ] **Step 1：写失败测试**
  - `budget stops before next request`：设 dailyUsd=0.01，faux 每次调用花费约 0.006。期望：第二次请求之前停下，`turn/end {stop:"budget"}`；没有遗留"只有 started、没有 result"的工具调用。
  - `budget resets at local midnight`：`spentToday` 在 `Asia/Shanghai` 时区，以 23:59 和 00:01 为分界正确计算。
  - `max steps`：maxSteps=2，模型一直调用工具。期望：第 2 步执行完后以 `stop:"max_steps"` 结束。
  - `repeat warn at 3, stop at 20`：同一个调用连续出现。期望：第 3 次的 tool/result 之后写一条 `notice`，内容包含"重复"；第 20 次时以 `stop:"loop_detected"` 结束，并且第 20 次的调用本身不执行。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。**
  - 预算：在每次调用模型之前检查。
  - 步数：在每一步结束时检查。
  - 打转检测：在执行每个工具调用之前检查。
- [ ] **Step 4：** 运行测试，确认 PASS。
- [ ] **Step 5：** 提交。

### Task 8：崩溃续跑

**Files：** Create `packages/loop/src/resume.ts`；Modify `createThread`；Test `packages/loop/test/resume.test.ts`

**Interfaces：**
- Produces：`planResume(events: HarnessEvent[]): ResumePlan`，返回值：

```ts
type ResumePlan =
  | { kind: "clean" }                                           // 最后一轮已经 turn/end
  | { kind: "retry-llm"; turn: number; step: number }           // 有 request、没有 response
  | { kind: "tools"; turn: number; step: number;
      rerun: string[]; interrupted: string[]; notStarted: string[] }  // 按 callId 分三类
  | { kind: "continue"; turn: number; step: number };           // 上一步完整，但本轮没有结束
```

`createThread` 在读完日志之后执行这个计划：
- `retry-llm`：重发这一步。
- `tools`：`rerun` 的重新执行；`interrupted` 的补写固定文本的错误结果；`notStarted` 的正常执行。
- `continue`：进入下一步。

- [ ] **Step 1：写失败测试**（手工构造日志文件，模拟"被杀"的现场）
  - `clean log does nothing`
  - `request without response is retried`：续跑之后出现第二条 `llm/request`，step 号相同；并且之前已经完成的工具没有被重新执行（execute 的调用计数不变）。
  - `idempotent started tool is rerun`
  - `non-idempotent started tool gets interrupted result`：结果文本和 Global Constraints 中的固定文本逐字一致；`write` 没有被再次调用。
  - `call logged but not started runs normally`
  - `resume then whole turn completes`：续跑之后，这一轮以 `turn/end {stop:"done"}` 收尾。
- [ ] **Step 2：** 运行测试，确认失败。
- [ ] **Step 3：实现。** 只看最后一个没有 `turn/end` 的轮次。
- [ ] **Step 4：** 运行测试，确认 PASS。
- [ ] **Step 5：** 提交。

### Task 9：终端对话演示 + 真机冒烟测试

**Files：** Create `apps/chat/src/main.ts`、`apps/chat/package.json`

**Interfaces：** 用法 `pnpm chat --log ./data/owner.jsonl [--model anthropic/claude-sonnet-4-5]`。模型也可以通过环境变量 `RETINUUM_MODEL` 指定，API key 按 pi-ai 默认方式从环境变量读取。程序起来后用 readline 交互：
- 输入的普通行以 `steer` 方式送入。
- 以 `>>` 开头的行以 `followUp` 方式送入。
- 按 Ctrl+C 一次 abort，连按两次退出。
- 实时打印 delta 和工具调用。

- [ ] **Step 1：** 实现 `main.ts`。
- [ ] **Step 2：真机验证。** 让模型"在 /tmp/retinuum-demo 新建一个 hello.txt 并读回"，然后用 `pnpm rt-trace ./data/owner.jsonl` 查看。确认 call → started → result 三条依次出现，并且有 `budget/charged`。
- [ ] **Step 3：崩溃验证。** 让模型执行 `sleep 30 && echo done`，在 sleep 期间用 `kill -9` 杀掉进程，然后重新启动。确认 trace 里出现那条"执行被中断，结果未知"的结果，并且对话能接着进行。
- [ ] **Step 4：** 提交，并在本计划末尾记下这次冒烟测试的结论。
