# 0103 Antigravity CLI 的检测、任务委派与余额监控

- 状态：Implemented（2026-12-13，任务第 3 轮用户批准）
- 日期：2026-12-13
- 领域：Hub 与运行、AI 协作与权限、安全
- 任务：`task_01M9QHHADNNFYRSEPYXWTMW09N`

## 背景

`packages/schema` 的 `AGENTS` 同时约束 Runtime 登记、目标、Job 和并发设置。只让 Runtime 识别新程序会使整份登记被拒绝。用量按连接授权，现有连接类型、快照来源和原生通道也不接受 Antigravity。不能借用 Pi 的引擎名或 Claude 的订阅身份。

接入的是 Google Antigravity CLI（`agy`），不是编辑器启动器。本机在隔离目录验证了 1.5.30 的版本和帮助，未使用真实账号。[非交互模式](https://antigravity.google/docs/cli/headless/)提供结果和会话 ID。[模型配额](https://antigravity.google/docs/cli/commands/usage/)从 1.5.22 起可用 `agy usage --json` 查询，Gemini API key 登录不支持此查询。[AI 积分](https://antigravity.google/docs/cli/commands/credits/)另有交互面板，不能把剩余配额、token 数或调用次数当成积分余额。

## 决定

### 1. 发现与委派

- 将 `antigravity` 加入 `AGENTS`，沿用 `antigravity@<runtime>` 及本机短名。`agy` 只是可执行文件名。Runtime 从自己的 PATH 查找并限时执行 `agy --version`，首版最低版本取 1.5.30。缺失、超时或版本不合格只略过此引擎。检测不登录、不读取用量、不发起模型请求。
- 沿用 Job 协议 2、目标列表、任务委派、项目默认目标、交接计划、审批和并发准入；引擎默认并发 1。Web 和 CLI 使用登记结果，不硬编码设备。安装不代表已登录；启动前以 `agy login --status` 检查，未登录明确失败，不弹登录流程。监控连接不是派单前提，也不用于切换执行账号。
- 只支持非交互任务。用独立 argv 传入 `agy --print`、完整轮次输入、`--disable-slash-commands`、`--output-format stream-json`、`--sandbox` 和可选 `--model`。不经过 shell，不自动跳过权限确认。按[命令参考](https://antigravity.google/docs/cli/reference/)，终端沙箱可能不生效；未验证 OS 隔离时登记 `none`，不得承接受管 Git 或其他要求隔离且无法满足的任务。Hub 和 Runtime 均拒绝不支持的交互、权限或账号绑定，不降级到其他引擎。
- 沿用工作目录、轮次凭据、取消、超时和脱敏规则。仅退出码为零且最终 `result.status` 为 `SUCCESS`、`response` 非空时取为报告；工具被拒提示保留在脱敏诊断中。校验 `conversation_id` 后作为 `session_id` 回传。只在同任务、同设备、同引擎和工作区且满足原续跑条件时用 `--conversation <id>`，不用全局最近会话。续跑失败不得静默重试。

### 2. 连接与读数

- `AIConnectionKind` 新增 `antigravity-subscription`，仅绑定指定 Runtime，拒绝 Hub 地址、API 密钥及清除密钥字段。只用于监控，不新增助手 Profile。只有连接所有者可查看、绑定、刷新和配置提醒；Runtime 管理者须显式允许该连接。登录与续期由官方 CLI 负责。
- 在原生通道的 hello 增加可选能力 `antigravity_usage`，新增同名请求和回执。以命令 UUID、连接 ID、绑定代次 UUID 和已认证 Runtime 关联。成功返回不可逆账号指纹和规范化读数，失败只返回登录失效、身份不明、账号变化、不支持、限流、超时或解析失败等枚举。Hub 复验归属与代次，丢弃迟到、重复和错绑结果。身份无法核实或变更时清除旧读数并要求重新绑定，不以设备名代替账号。
- `AIQuotaSnapshot` 新增 `source: "antigravity"`，含 Hub 确认的 `sampled_at`、模型配额 `windows` 和可选非负十进制积分 `credits_remaining`。至少有一种有效读数。窗口按模型组及限额周期唯一标识，沿用 `AIQuotaWindow` 的标签、时长与重置时间；仅在此分支要求 `used_percent`（0–100）或 `remaining_count`（非负安全整数）二选一。剩余百分比只转换一次；不凭空补分母、重置时间或零值。
- 固定调用 `agy usage --json` 获取配额。积分只取明确标识的官方余额字段；若仅有交互面板，按 ADR 0054 的隔离原则，在经过验证的版本、专用空目录和禁用扩展的受限环境中，用有时限、缓冲区有界的短时伪终端只读内置 `/credits`。无法先确认命令、身份或安全环境，或出现未知提示时停止，积分显示不可用，仍可显示已核实的配额。不向模型发消息，不购买积分、不变更计费设置，不访问私有接口，不读取令牌、Cookie 或历史，不保存原始用量输出。
- 沿用连接用量视图、手动刷新和开启监控后每 15 分钟轮询。同一绑定合并并发查询。离线或临时失败保留旧值和原时间并标明状态；部分成功不刷新缺失项的时间。仅新鲜读数触发去重提醒：百分比用 `remaining_percent`，积分用 `balance`（单位为积分），次数仅展示。Web 按单位分别显示余额、模型组、重置时间及不可用状态。

## 后果与验收

- 先升级 Hub，再升级 Runtime。旧 Runtime 不声明新引擎或用量能力，不接收新请求；严格校验的旧 Hub 不应收到新枚举或 hello 字段。不修改既有快照，不手改导出物。
- 用合成 CLI、终端记录和 schema 测试覆盖版本探测、混合设备登记、离线目标、派单与续跑隔离、非零退出、缺失结果、取消、权限拒绝及旧版本兼容。
- 验证用量与积分分别可用、真实零值、缺失值、API key 不支持、解析失败、超时退出、账号切换、跨所有者拒绝、过期回执与提醒去重。核对日志无身份原文或凭据。实现阶段运行全量检查，浏览器检查任务选择和余额显示。

## 修订记录

- 2026-12-13，用户在任务第 5 轮要求提交并部署，随实现 PR 将状态更新为 Implemented。
