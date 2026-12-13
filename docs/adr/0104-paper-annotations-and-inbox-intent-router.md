# ADR 0104：文本引用锚点覆盖层批注与统一收件箱意图路由

- **状态**：Accepted（2026-12-13 人类批准，随阶段 3 实现）
- **范围**：`packages/schema`、`packages/api-client`、`apps/hub`、`apps/web`

## 背景

1. **批注与引用不污染纯文本 Markdown，也不应限制 AI 粒度**：vault 中的笔记保持干净 Markdown，不强行拆成带 UUID 的 Block 对象；人类需要可靠的段落批注与跨文档引用，而 AI 需要能自由跨段落/跨文件生成、更新或删除动态边注。
2. **输入不预分类**：用户希望把任何链接、会议通知、灵感直接投入统一收件箱，由后台意图路由器（支持可插拔判别模型或 LLM）判断其属于任务、知识笔记还是某张书桌的参考材料。

## 决定

1. **文本引用锚点覆盖层（`PaperAnnotation`）**
   - 在 `packages/schema/src/workbench.ts` 定义 `TextQuoteAnchor`（`exact` + 可选 `prefix` / `suffix` / `heading` / `page`，遵循 W3C TextQuoteSelector 思路）与 `PaperAnnotation`（前缀 `ann_`）。
   - 批注存储在 Hub `hub.sqlite` 的 `paper_annotations` 表（按 `owner` 隔离），不改动 vault Markdown 正文。
   - 区分 `author: "human"`（持久化人类批注与引用）与 `author: "ai"`（动态可重算边注，可随时更新或移除）；可选携带 `target_ref` 指向关联笔记或任务。
   - 提供 human 专属接口：`GET /v2/desk/annotations?doc=<id>`、`POST /v2/desk/annotations`、`DELETE /v2/desk/annotations/<id>`。
   - 为主对话内置助手新增 `ui.desk_annotate` 动作：校验目标文档可见性后，直接写入一条 `author: "ai"` 边注并实时推送给浏览器。

2. **可插拔收件箱意图路由（`POST /v2/desk/inbox-route`）**
   - 定义 `InboxIntentRequest` 与 `InboxIntentResult`（含 `intent`、`confidence`、`suggested_title`、`suggested_desk`、`reason`、`evaluator`）。
   - Hub 内部抽象 `InboxIntentEvaluator` 端口：默认提供低延迟启发式路由（识别链接/论文/会议待办/灵感并匹配活跃项目书桌），预留自定义判别模型/LLM 挂载点。

## 后果

- 人类选中任意文本即可留下跨编辑稳定的边注，AI 边注可随时重算且不受段落对象限制。
- 收件箱输入无需预先选类型，即可即时获得归类与落桌建议，一键采纳。
