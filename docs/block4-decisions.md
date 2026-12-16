# 第 4 块：记忆 —— 决定和理由（草稿，12-16）

## 1. claude-mem 的总结提示词能不能换成私人助理场景？——能

设计文档第 6 节的前置问题："先确认 claude-mem 负责总结的那段提示词能不能换成私人助理场景的；换不了就只用它的存储和检索。"

**查源码的结论**（claude-mem 17.2.0，`refs/claude-mem`）：
- 它有"模式"（mode）机制：一个 JSON 文件管观察类型、概念词、32 段提示词。用 `CLAUDE_MEM_MODE` 选，自己的模式文件放 `CLAUDE_MEM_MODES_DIR`，不用改它的代码。
- 官方带的模式：code（加 29 种语言）、email-investigation、law-study、meme-tokens，**没有私人助理的**，我们自己写了一个：`experiments/claude-mem-spike/modes/personal-assistant.json`。
- 改不了的部分：观察的 XML 骨架里固定有 `files_read` / `files_modified`（留空即可）；小结的字段名固定（request / investigated / learned / completed / next_steps / notes），只能改说明文字。都不影响使用。
- 一个 worker 只能用一种模式（启动时加载）。
- 接入方式：它没有"普通消息"接口，只认工具事件。照它自带的 iMessage 接入做法：把一段对话当成一个假的工具事件（`tool_response` = 对话文本）发进去。四个接口：`/api/sessions/init`、`/observations`、`/summarize`、`/session-end`。
- 隔离：查询可以带 `project`、`platformSource` 过滤，但**不强制**，不带就查全部。所以必须由我们的包装层每次强制带上（设计文档本来就这么定的）；要硬隔离可以每个分身一个 worker（各自的数据目录和端口）。
- 运行要求：Bun；向量库 Chroma 可关（`CLAUDE_MEM_CHROMA_ENABLED=false`，只用 SQLite 全文检索）；总结用的模型可以指向百炼（`CLAUDE_MEM_PROVIDER=openai-compatible`）。
- 删除：能按条删、按会话删；没有"按条件批量忘记"。

**实测**（12-16，百炼 deepseek-v4.1-flash，HOME 指到临时目录，不碰主人自己 Claude Code 的 claude-mem）：把评测里的"深圳出差"对话按主人的每条消息切成 8 段喂进去，记下 10 条观察和 1 份小结（原文见 `experiments/claude-mem-spike/trip-*.txt`）：
- 订单号 FL-20261223-88417、确认号 HT-7Q2K9、电话 0755-8833-2107、金额全部原样记下；
- "下周三"换算成了 2026-12-23；
- 待办（12-22 晚 8 点提醒带合同）、人物（周岚）、待定事项（去不去广州）分类正确；
- 不足："不坐红眼、要靠窗"没有单独记成一条"偏好"，只出现在机票那条和小结里。模式提示词要加强"偏好单独成条"。

**结论**：用 claude-mem 的总结（自定义 personal-assistant 模式），不只是用它的存储。
