# 第 13 块：产品层 —— 决定记录（12-20）

按「模型能做的不用代码做」：每日总结、分身模板几乎不写代码；代码只管安全（工具白名单、密钥仓库）、预算、上限和持久。

## 1. 控制台「渠道」页

- **只看状态，不在控制台填凭证。** 凭证照旧只放连接器进程的环境变量（第 8 块定的）。页面上只有：在不在跑、推送走不走它、主人 id 设没设、最近一次发送出错，以及怎么启动（命令 + 环境变量**名字**）。推翻 remaining-plan 里「在控制台配渠道、不用手写环境变量」：那要把密钥存进网关、再发给渠道进程，多一个泄漏点。
- **网关怎么知道谁是哪个渠道**：渠道都用网关口令连进来，名字都是 owner，分不出来。所以渠道公共层（`createChannel`）在 `start()` 时自报一条 `channel-status`（渠道名、推送、主人设没设），发送出错时再报一次带错误。网关记在内存里，跟着连接走：断了就没了。
- 主人才能用的新调用：`clients`（连着的客户端：名字、角色、连上时间、渠道自报的状态）、`connectors`（有哪些连接器、怎么启动）。
- **连接器目录**在 `packages/home/src/connectors.ts`。测试核对：每个变量名真的在 `apps/<渠道>/src/main.ts` 里出现、渠道名和连接器里的一样、`pnpm <渠道>` 有这个命令——连接器改了变量名，测试会提醒改目录。
- 没做：平台那头的连接状态（比如飞书长连接断了在重连）不报。只有「连着网关」和「最近一次发送出错」。

## 2. 每日总结：不是代码，是一个定时任务

- 没有写死的总结流程。控制台聊天页的「开启每日总结」按钮就是**替主人说一句话**（发之前弹窗给主人看原文）：「请每天晚上 9 点（按我的时区）给我发一份当天的总结……用你的定时任务设好」。分身自己用 `routine` 建 cron 任务；到点它收到 `[定时任务「…」]`，自己翻今天的记录写总结，结果按主动推送发给主人（第 4 块）。
- 测试（`packages/home/test/daily-summary.test.ts`，假模型）：建 cron 任务 → 到点 → 一轮主动推送，来源 schedule。
- **顺带修的**：定时器没有任务时一觉睡 60 秒，这期间新加的任务不会叫醒它，到点最多晚一分钟。现在 `add` 之后叫醒重算（两圈同时在跑时，后算完的那圈作数，只留一个定时器）。

## 3. 分身模板

- `packages/persona/templates/<id>.md`：家庭管家（household）、工作助理（work）、学习伙伴（study）。控制台「新建分身」可选一个，填进做法，id 也顺手填上（可改）。
- 第一行是「名字：一句话」——别的分身的列表里只显示第一行。
- 内容只写它管什么，留出「（主人补上：…）」的地方；不写「你应该……」这类规矩。
- 网关调用 `persona-templates`（主人才能用）。

## 4. 分身各自的工具白名单和预算

- **存哪**：`personas/<id>/config.json`：`{ tools?: string[], dailyUsd?: number }`。`tools` 写工具名、`group:fs` 这类组名或 `*`。没有文件 = 没有自己的限制。
- **怎么管**（安全和预算是代码的事）：
  - 开线时只把清单里的工具给模型；每次调用再按**最新**的设置过一遍权限档案（第 3 块的 `decide` 本来就有白名单）。所以**收紧立即生效，放宽要等线重开（重启网关）**：工具清单在提示词快照里，线开着时一改就破坏提示词缓存，不值得。
  - `history_read` 总在：清理和摘要留下的占位要靠它取回原文。
  - 预算：loop 的预算可以给几份，哪份先用完都停。一家子合起来的上限还在外面（第 5 块），分身自己的额度在里面再管一层；分身的花费按它的线合计。
- **只有主人能改**：网关 `persona-config`（owner 才能调，set 不给就只读，`null` 去掉一项）；控制台「分身」页每个分身有「工具和预算」。
- **分身改不了自己的设置**：write / edit 写任何 `personas/*/config.json` 一律拒绝（大小写不同、经符号链接也认得出）。
  - 题目给了两条路：「主人的线要审批」或「放到分身写不到的地方」。都没选：**直接拒**。审批一旦批了，模型就能给自己加工具、加预算；主人要改去控制台点。而「放到外面」挡不住——不开沙箱时文件工具能写整台机器。
  - 管不到 bash（和技能保护一样，命令改了哪个文件看不出来）。开了沙箱时主人的命令写不了数据目录、非主人的命令看不到它。
- **有自己限制的分身不能借别的分身绕过限制**（第 12–13 块评审 #3，见文末）：在分身目录下只能写自己的目录（建不了新分身）；它用 `send` 发出的消息到对方那里算外部内容。
- **文件坏了**（不是合法 JSON、内容不对）：工具清单按空算（往安全的方向错），预算回到只受一家子的上限。

## 5. 密钥仓库完整版（§5.7）

和第 6 块的 `RETINUUM_VAULT`（开沙箱时环境变量的替身）是两回事，没合并，见文末「没做的」。

### 存
- **macOS：系统钥匙串**，用 `security` 命令（不装原生依赖）。写入走 `security -i` 的标准输入，值不出现在命令行参数里（`ps` 看不到）；值先转 base64，不操心引号。`security -i` 出错也返回 0，所以写完读回来核对。服务名带数据目录的哈希，几个数据目录互不相干。`data/vault-index.json` 只有名字、时间、给哪个分身。
- **别的系统：加密文件** `data/vault.json`，每条单独 AES-256-GCM，名字当附加数据（挪到别的名字下解不开）。钥匙来自 `RETINUUM_VAULT_KEY`（32 字节，base64 或十六进制），没有就生成 `data/vault.key`（0600）。**说实话**：钥匙和密文在同一个目录时，只防「单独把 vault.json 传出去、备份到别处」，不防能读整个数据目录的人。要防就把钥匙放环境变量。
- `RETINUUM_VAULT_BACKEND=file` 在 macOS 上也用文件。测试：文件版到处都测，钥匙串版只在 macOS 上测（别的系统跳过）。

### 录
- 控制台「密钥」页：名字、值（密码框）、给哪个分身（可不选）、可选的吊销请求。网关 `vault-set` / `vault-list` / `vault-delete` 只有主人能调；值只进不出：列表只有名字和时间，回复和出错信息里都不带值。

### 用
- 工具参数里写 `{{vault:名字}}`，**只在这几处换成真值**：web_fetch 的 `headers`、`body`，bash 的 `env`。网址和命令里不换：网址会进对方和代理的日志，命令行 `ps` 看得到。
- 为此 web_fetch 能调接口了（`method`、`headers`、`body`）：跳转到别的网站时请求头和请求体都不带、改成 GET；非 GET 不重跑（`idempotent` 可以按参数定）、算对外动作（`outbound` 可以按参数定）。bash 多了 `env`。
- **只有主人的线能用**；群、访客的线里用引用直接报错。给了分身的密钥别的分身用不了。
- **沾了外部内容的一轮里带引用的调用要主人批**（「以后都允许」不算数）：引用本来就是往外送东西。审批卡上是引用，不是值。
- **擦**：任何工具的输出里出现仓库里的值，记日志、给模型看之前换回 `{{vault:名字}}`。值短于 8 个字符的不让存（`vault-set` 报错）：擦它会误伤正常文字，而且太短的擦了也护不住。
- 系统提示里只多一段事实：这条线能用哪些密钥名、引用写在哪、输出里的值会换回引用。仓库空着不写。
- 文件工具碰不到数据目录里仓库自己的文件（`vault.json`、`vault.key`、`vault-index.json`），也碰不到别的密钥文件（`gateway.token`、`clients.json`、`pairings.json`、`hooks.json`、`push/vapid.json`）。
- 真值第一次用时全读一遍放在内存里，之后只跟着这个进程的增删改（仓库只有网关在写）；**在钥匙串里手动改了要重启网关**。一条读不出来（比如生成 `vault.key` 以后又设了 `RETINUUM_VAULT_KEY`）只跳过这一条、记一笔（只有名字），控制台列表里标「读不出来」，删掉重录。

### 聊天里贴出来的
- 主人在主人私聊里说的话（来源 owner、不算外部内容）里像密钥的：收进仓库，名字 `pasted-<主人时区的日期>-<8 位十六进制>`（撞上已有的名字就再换一个，不会顶掉已有的密钥），原文换成引用，消息末尾附一句事实「已存进密钥仓库，原文换成了 {{vault:…}}」。分身看到的、日志里记的、记忆里存的都是引用。同一个值再贴一次用原来的名字。
- 别人说的（群、访客、主人域里的外部事件）：直接换成「[疑似密钥，已隐去]」，不收。仓库里已有的值不管谁说的都换成引用。
- **认法是保守的**（宁可漏，不误伤）：
  - 有前缀的直接认：`sk-…`、`ghp_…` 等 GitHub 令牌、`xox…`（Slack）、`AKIA…`（AWS）、`AIza…`（Google）、JWT、PEM 私钥。
  - 没前缀的：32 个字符以上连成一串（字母数字和 `_-`），大写、小写、数字各至少 2 个，字符类别换得够勤（≥0.45：随机串约 0.6，驼峰标识符 0.2–0.4）。熵不行：长的驼峰名字和随机串的熵差不多（实测都在 4 上下）。
  - **不认纯十六进制**：git 提交号（40 位）、sha256、UUID 都是十六进制，主人常贴；代价是纯十六进制的密钥认不出。
  - **不认网址和路径里的**（文档 id、`data:` 图片；没写 `https://` 的也算：词里带 `/`，或「域名?…」「域名:端口」开头），代价是网址参数里的密钥、带 `/` 的 base64 密钥认不出（有前缀的照样认）。
  - **不认「名字=值」里名字不像密钥的**（`id=`、`msgid=`、`file_key=`）；名字里有 api_key、access_key、secret、token、passw、pwd、auth、credential、private 的照样认（`OPENAI_API_KEY=…`）。
  - **不认渠道的 id**：飞书 `om_`/`oc_`/`ou_`/`on_`/`img_v3_`/`file_v3_`、微信 `wxid_`、`msg_` 开头的，企微 `wr`/`wm`/`wo` 开头的 32 位。
  - 阿里云：AccessKey ID（`LTAI` + 12–28 位）直接认；Secret（30 位字母数字）标明了（`AccessKey Secret`、`access_key_secret`）或同一条消息里有 AccessKey ID 时认。
  - 32 位随机串约 5% 认不出，64 位约 0.5%。
- 管不到：渠道自己的入站队列、平台服务器上的原消息（飞书里那条还在）。

### 删和吊销
- 每条可以带一个主人给的吊销请求（url、method、headers、body，里面可以写 `{{vault:这个名字}}`）。删的时候先发出去，再删；不管成没成都删，回复只说状态码（对方的回应可能把密钥回显出来）。没成就说「去服务商后台手动吊销」。
- **没有内置服务商清单**：各家吊销接口不一样、会变；主人知道自己的。

### 仓库挡不住的（说实话）
- 仓库防的是密钥**意外**进对话、日志、记忆，不防分身故意：bash 拿到的是真值，`echo $T | base64`、倒过来、截一段、分几次输出，擦不到。
- **没开沙箱时**，主人线的 bash 能读整个数据目录（`vault.key` + `vault.json` 就能解出所有值），也能跑 `security find-generic-password -s retinuum-vault:… -w` 从钥匙串拿值（同一个用户）。
- **开了沙箱时**：所有线的命令都读不到数据目录里的密钥文件（`vault.key`、`vault.json`、`gateway.token`、`clients.json`、`pairings.json`、`hooks.json`、`push/vapid.json`，srt 的 `denyRead`；只列已经在的文件——Linux 上 bwrap 给不存在的路径会在宿主上建占位文件）；`RETINUUM_VAULT_KEY` 这类名字的环境变量本来就拿不到。**但钥匙串挡不住**：实测（12-20，macOS）沙箱里主人的命令跑 `security find-generic-password … -w` 照样拿到值。所以开沙箱又要挡住 bash 时，用 `RETINUUM_VAULT_BACKEND=file` + 环境变量里的 `RETINUUM_VAULT_KEY`。真要防到底，得把仓库和沙箱的替身打通（见下）。
- 对方把请求里的密钥回显在响应里的，响应里那段会被擦成引用；回显成别的样子（编码过）擦不到。

## 6. loop 的三处通用改动

- `ToolDefinition.outbound`、`idempotent` 可以是按参数定的函数（只看参数、没有副作用）。
- `ThreadConfig.budget` 可以给几份，哪份先用完都停。

## 测试和变异检查

新测试：`persona/test/config.test.ts`、`persona/test/templates.test.ts`、`home/test/persona-config.test.ts`、`home/test/vault.test.ts`、`home/test/vault-home.test.ts`、`home/test/connectors.test.ts`、`home/test/daily-summary.test.ts`，web_fetch / bash / resume / gates / policy / schedule / channel 各加了几条。

变异检查都被抓到：开线不按白名单过滤、不按最新设置拦、分身预算不算、一家子预算拿掉、config 保护拿掉、不分大小写、不解链接、坏文件不按最严、负预算不拒；跨站跳转还带头、跨站不改 GET、303 不改 GET、不传 method/body；收密钥不看是不是主人原话、不擦输出、非主人线能用引用、分身限定不管、带引用不算对外、仓库文件不护、网址里的也认、不看字符类别、名字不做附加数据、入站不擦已知值、Home.send 不过仓库；渠道出错不报；定时器加任务不叫醒。
没抓到的一处：网关断开时不删连接记录——`clients` 按在线的令牌列，删不删结果一样，只是内存不还。

## 没做的

- **控制台填渠道凭证**：见第 1 节。
- **放宽工具白名单热生效**：见第 4 节，要重启网关。
- **新仓库和沙箱替身打通**：开沙箱时让 bash 拿到替身、代理发往指定 host 时才换真值（第 6 块的做法），模型就连变形都看不到真值。要每个密钥配 host，另起一块做。
- 每日总结没有内置提示词、模板任务（模型自己写）。
- 控制台没有自动化测试（只 `node --check`）；新页面没在真浏览器里点过。
- 都没用真模型跑过；网关协议版本没加（新调用是加出来的，旧控制台照常能用）。

## 第 12–13 块评审

| # | 问题 | 怎么改的 | 测试 |
|---|---|---|---|
| 1 | 仓库里一条解不开（比如生成 `vault.key` 后又设了 `RETINUUM_VAULT_KEY`），每次 `Home.send` 都抛错 | 读不出来的跳过、记一笔（只有名字），别的照常；`vault-list` 里带 `broken: true`，控制台标「读不出来」；用它的工具调用报错「读不出来，删掉重录」；能照常删 | `vault.test.ts`「an entry that can't be decrypted…」 |
| 2 | 自动收的名字 `pasted-<日期>-<4 位>` 一天撞名约 1/400，`set` 悄悄顶掉 → 旧引用指到别的密钥；日期按 UTC | 后缀 8 位十六进制；撞上已有的名字就再换（自动收的永不覆盖）；日期按主人时区（`startHome` 传 timezone） | 「pasted names use the owner's local date and never overwrite…」，原有的名字格式测试 |
| 3 | 受限分身借道：`send` 托 main 办事，或写 `personas/<新 id>/AGENT.md` 建一个没有限制的分身 | 规则：主人定的限制（工具清单或预算，文件坏了也算）跟着分身走。(a) 有限制的分身用 write/edit 在分身目录下只能写自己的目录（`guardPersonaConfig`），建不了新分身、改不了别的分身；(b) 它 `send` 出去的消息到对方那里算外部内容（`createHousehold` 里和「本轮沾染」「群线发出」同一处），对方这一轮的对外动作和写文件要主人批（「以后都允许」不算数）。没有限制的分身（main）照旧能建分身 | `persona/test/config.test.ts`「a persona with limits of its own can't write…」，`household.test.ts`「a message from a persona with limits…」 |
| 4 | `/push/apns` 收 node 令牌：拿到 node 令牌就能登记、收审批通知里的 `/push/answer` 签名，等于能批 | 只认 owner 令牌（App 本来就用自己的 owner 令牌登记） | `apns.test.ts`（node 401、owner 200） |
| 5 | 开了沙箱，主人线的 bash 照样读得到 `vault.key`、`vault.json` | 开沙箱时所有线的命令 `denyRead` 数据目录里的密钥文件（`DATA_SECRETS`：仓库、`gateway.token`、`clients.json`、`pairings.json`、`hooks.json`、`push/vapid.json`；每次包装时只列已经在的，避免 Linux 上 bwrap 建占位文件）；文件工具也碰不到同一批文件。钥匙串挡不住（沙箱里 `security … -w` 实测拿得到），文档写明，开沙箱要挡 bash 就用文件版 + 环境变量钥匙 | `sandbox.test.ts`「no thread's command can read the secrets…」（真沙箱），`vault.test.ts` 文件工具那条 |
| 6 | 擦不到变形的值；短值 | 变形（base64、分段输出）写进「仓库挡不住的」；短于 8 个字符的不让存 | 「refuses values shorter than 8 characters」 |
| 7 | 认密钥误伤：没写协议的网址和路径、`key=<id>`、渠道 id；漏了阿里云 AccessKey | 见第 5 节「聊天里贴出来的」：带 `/` 的词和「域名?…」不认；「名字=值」的名字不像密钥不认；飞书/微信/企微的 id 前缀不认；加阿里云 ID 和 Secret（标明了或同一条里有 ID） | `detectSecrets` 两张表：realistic negatives / positives |
| 8 | 钥匙串每次读起一个 `security` 进程，原来每次增删后整个缓存重读 | 内存里的值只跟着本进程的 set/delete 增删，工具调用也从内存取；手动改钥匙串要重启网关 | 「values stay in memory…」（数 get 次数） |
| 9 | `clients.add` 同名悄悄换掉任何角色：`pair --name <adapter 名>`、node-token 都能顶掉别的令牌 | `add` 遇到已有名字报错，除非 `{replace:true}`；配对拒绝别的角色在用的名字（生成时、兑换时都查，兑换时 409），同名 owner 重新配对 = 换令牌；node-token 只换同名的 node 令牌；吊销 owner 令牌连带 `<名字>-node` | `pairing.test.ts`「names are not silently taken over…」，`devices.test.ts`（再要一把、名字被占） |
| 10 | `RETINUUM_TRUST_PROXY` 信任任何人的 X-Forwarded-For；配对文件 CLI 和网关同时写 | 只有 socket 对端是本机（127.x、::1、::ffff:127.x）才看这个头。配对文件的并发：**接受，不加锁**——两边都是同步的读-改-写（中间没有 await），窗口在毫秒以内；最坏是 CLI 的写盖回了刚兑换掉的码（10 分钟内能再兑换一次，换出的还是同名设备的 owner 令牌，顶掉刚配上的那把）或新码丢了（重跑 `pair`）。`clients.json` 的 CLI 与网关并发同理 | `gateway-roles.test.ts`「X-Forwarded-For counts only when the socket peer is loopback」 |
| 11 | 设备自报的能力没上限、原样给模型 | 最多 32 个、名字 ≤64、说明 ≤300 字、params JSON ≤4KB；`device list` 的结果包成外部内容（「设备自报的能力表」），和调用结果同一个包法，但不让本轮沾染 | `devices.test.ts`「capabilities a device reports are capped」、list 结果带 EXTERNAL_CONTENT |
| 12 | `sw.js` 通知 tag `approval-<seq>`：不同线同一个 seq 互相顶掉 | tag 带 `<分身>/<线>#<seq>` | `apps/console/test/sw.test.ts`（假 self 里跑 sw.js） |

- 每条都是先写失败的测试，再改，再把改动撤回确认测试会红（变异检查），全部抓到。
- **委托的花费**（#3 没改的部分）：受限分身托别的分身办事，花的钱记在干活的那个分身头上，受一家子的总上限管；对方这一轮沾了外部内容，对外动作要主人批，所以借道最多花钱、做不了对外的事。不按「谁托的」记账：要追踪消息链，不值得。
- 管不到的照旧：bash 写分身目录（不开沙箱时）——和 config.json、技能保护同一个限制。
