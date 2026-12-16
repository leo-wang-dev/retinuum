# Retinuum

一个从零写的私人助理 Agent Harness：给一个人配一个（以后是一组）AI 分身，替主人记事、跑腿、接待。

> 进行中。第 1 块（core + loop）已完成，第 2 块（收件箱）在做。

## 现在能做什么

- **日志优先**：每一步（收到的消息、模型请求和回复、工具调用和结果）先写进只追加的事件日志，上下文由日志投影出来，可以逐字重建发给模型的请求。
- **崩溃续跑**：进程被杀后重启，从日志判断停在哪一步接着干；可重跑的工具重跑，不可重跑的告诉模型"结果未知"，并清理残留的子进程组。
- **停止闸**：中断、插话、排队、打转检测、步数上限、每日预算。
- **上下文压缩**：清理旧工具输出 → 写带出处编号的摘要检查点（主人原话由代码原样保留）→ 超长重试；模型可用 `history_read` 按编号翻原文。附压缩评测（`pnpm compact-eval`）。
- **终端演示**：`pnpm chat`。

## 用法

```bash
pnpm install
pnpm test          # 单元测试
pnpm typecheck
DASHSCOPE_API_KEY=... pnpm chat   # 默认模型 bailian/deepseek-v4.1-flash
```

## 文档

- [设计文档](docs/2026-12-04-harness-design.md)：架构和写的顺序
- [第 1 块的决定](docs/block1-decisions.md)：每个取舍和理由
- [心得](docs/insights.md)、[讨论记录](DISCUSSION.md)、[评测报告](docs/evals/)

## License

MIT
