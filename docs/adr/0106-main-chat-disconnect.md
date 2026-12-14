# ADR 0106：主对话断线续跑与显式停止

- **状态**：Implemented（2026-12-15，PR #411）
- **范围**：packages/schema、packages/api-client、packages/storage、apps/hub、apps/web

## 背景

手机页面离开、网络断开与点击停止都会中断 HTTP 请求。Hub 无法据此辨别人是否要求停止。对已经执行工具的轮次自动重发有重复写入风险。

## 决定

1. AssistantChatRequest 增加可选的 keep_running: true，仅主对话的内置 API 助手支持。Hub 接受后即使客户端断线也继续同一轮，保留既有超时、关闭服务、删除会话与权限边界。未选择的客户端和原生引擎沿用原行为。
2. POST /v2/assistant/chat/stop 使用严格的 AssistantChatStopRequest（conversation、request_id 为原对话与原请求），返回既有 AssistantTurn。仅 human 可停止本人匹配的主对话轮次。重复停止不影响后来的请求，客户端以持久化状态为准，不把断线当作已停止。
3. 主对话最新页通过 include_latest_turn=1 请求 AssistantMessagePage 可选字段 latest_turn（AssistantTurn）。网页打开、回到前台或断线重连时读取最新消息页，仍在运行时短暂轮询，完成后显示已保存结果。仅查询，不重发提示或工具。旧客户端未请求新字段时保持原响应。
4. 不改数据库，不承诺 Hub 重启后继续执行。工具结果不明仍须核查，不重放。

## 修订记录

- 2026-12-15 人类批准实施。明确最新页查询参数，Storage 按现有索引读取最新轮次。
