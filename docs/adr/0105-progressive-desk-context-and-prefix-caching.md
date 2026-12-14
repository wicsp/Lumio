# ADR 0105：渐进式书桌上下文（L0/L1/L2）、前缀缓存优化与上下文透视

- **状态**：Accepted（2026-12-14 人类批准）
- **范围**：`packages/schema`、`packages/assistant`、`packages/api-client`、`apps/hub`、`apps/web`

## 背景

1. 将整张书桌和项目的完整正文直接塞进每轮对话会导致 Token 膨胀、首字延迟上升和注意力稀释；且此前 `packages/assistant` 将每秒变化的 `current_time_utc` 拼在 `messages[0]`（System）前部，导致每轮与工具调用步之间 KV 前缀缓存几乎全部失效。
2. 长期项目需要跨会话恢复“上次停在这里”的工作记忆；开发期需要可视化工具直接透视每轮发给模型的上下文来源、内容、Token 构成与前缀缓存命中情况。

## 决定

1. **前缀缓存友好排布（Stable Prefix First）**
   - 将静态指令、用户显式记忆、工具清单固定在 `messages[0]` 前部，**将 `current_time_utc` 移至末尾动态数据块**，保证每轮及同轮多步调用之间静态前缀逐字节稳定，提高各模型供应商的 KV Prefix Cache 命中率。
2. **三层渐进式披露（L0 / L1 / L2）**
   - **L0（桌面与项目轻索引）**：每轮对话在动态尾块注入当前书桌的纸张清单（仅槽位、ID、标题）与所属项目指针（ID、标题、目标），不塞正文。
   - **L1（按需拉取）**：模型按需调用既有授权读取工具（`knowledge.note.show`、`work.task.show`、`work.project.show`）获取详细正文。
   - **L2（后台轻量摘要工作记忆 `DeskBrief`）**：Hub 在 `hub.sqlite` 的 `desk_brief` 表按 `(owner, desk_id)` 缓存 3 段短摘要（`summary`、`recent_changes`、`suggested_next`），优先调用已配置的轻量摘要模型刷新，未配置时用确定性规则兜底。人类在 `00 · 状态卡` 与助手在 L0 索引共用同一份工作记忆。
3. **开发期上下文透视接口（`GET /v2/desk/context-inspector`）**
   - 仅授予 `human`，读取本人主对话已持久化的 `assistant_contexts` 请求快照，拆解为带来源标签、缓存区分类（`stable_prefix` / `append_history` / `dynamic_tail`）、内容与估算 Token 数的块列表，并计算相邻轮次的前缀哈希匹配与预估缓存命中率。
