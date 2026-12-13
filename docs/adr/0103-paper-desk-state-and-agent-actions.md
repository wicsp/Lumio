# ADR 0103：纸面书桌状态持久化与助手摆纸动作

- **状态**：Accepted（2026-12-13 人类批准，随阶段 2 实现）
- **范围**：`packages/schema`、`packages/api-client`、`apps/hub`、`apps/web`

## 背景

纸面书桌（Paper Desk）以「每项目一张书桌、每张桌上摊开至多 4 张主纸 + 右侧临时参考纸」为工作模型。此前每张桌子的摊开列表仅存在浏览器 `localStorage` 中，导致两个限制：
1. 跨设备（Mac / iPad / 不同浏览器）无法共享同一张桌子状态；
2. 内置助手虽然支持 `ui.navigate` / `ui.show`，但无法将新生成的草稿或相关资料直接“摆”到用户桌面上（特别是用户未停留在当前页面或跨设备打开时）。

## 决定

1. **Hub 持久化 Desk State**
   - 在 `packages/schema/src/workbench.ts` 新增 `DeskPaperKind`（`home | note | task`）、`DeskPaperRef`、`DeskState` 与 `DeskStateUpdate` 契约，每张书桌主纸列表上限固定为 4。
   - Hub 在 `hub.sqlite` 新增按 `owner` 隔离的 `desk_state` 表，对外提供仅授予 `human` 的接口：
     - `GET /v2/desk`：读取当前用户的 `DeskState`；
     - `PUT /v2/desk`：校验并保存当前用户的 `DeskStateUpdate`，返回带 `updated` 时间戳的 `DeskState`。
2. **助手摆纸动作 `ui.desk_place`**
   - 扩展 `WORKBENCH_TOOLS` 与 `WorkbenchAction`，新增 `ui.desk_place`（仅对主对话内置助手开放，不进入外部 Agent 能力目录）：
     - 参数：`desk?`（项目 ID 或 `"free"`）、`slot`（`"primary"` | `"reference"`，默认 `"reference"`）、`target`（`ResourceRef`）、`note?`（简短说明）。
     - Hub 发出前沿用既有可见性校验（`resources.resolve(ref.id, identity)` 必须为 `visible`）。
     - 当 `slot === "primary"` 且目标为笔记、任务或项目主页时，Hub 同时将对应 `DeskPaperRef` 幂等写入该用户的 `desk_state`（遵守 4 张主纸上限），再向活跃浏览器推送实时 `ui` 事件。

## 后果

- 浏览器与 Hub 同步桌面状态；本地 `localStorage` 仅保留作为首次迁移/离线兜底。
- 助手可以以低信息密度简短回复，同时把详细草稿或参考资料直接摆上桌面或拉到右侧。
- 现有 Classic 与 React 界面不受影响。
