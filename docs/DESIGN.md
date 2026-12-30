# Lumio 设计（总览）

> **现行设计由本文件和 [`design/`](design/) 下的分册组成**，只写现在生效的规则与边界，不保留历史，不写功能清单和进度。
> 本文件写目标、总体结构、工程基础、存储权威和流程；各模块的规则在分册里。AI 开工时读本文件，再读任务说明里列出的分册（ADR 0036）。
> 规则后的 `ADR 00xx` 说明出处，想知道"为什么"时再去查；小改动可以只标任务或 PR 编号（ADR 0036）。

> **开发期基线已实施**（[B0-0](tasks/B0-0-dev-baseline.md)，[ADR 0068](adr/0068-dev-baseline-remove-legacy-compat.md)）。
> 1.0 前契约变更默认允许破坏性更新。遇到既有数据需要调整时，PR 提供一次性离线处理步骤。长期兼容限于 Hub 接受当前与上一正式版本的 Runtime，以及 vault 手写 frontmatter 的宽容规则。

个人文件可分布在多个 Runtime。已授权的个人助手按需使用同一人的资料，保留凭据、身份与外部授权边界。参见 [ADR 0135](adr/0135-owner-files.md)、[按需读取与采用](adr/0137-device-reading-and-retention.md)和[分布式文件计划](tasks/distributed-files.md)。
Typst 文稿和演示由设备构建，按版本保存 PDF 与可编辑源码包。见 [Typst 交付](design/typst.md)和 [ADR 0138](adr/0138-typst-delivery.md)。前台委派与模型重试见 [ADR 0139](adr/0139-foreground-handoff.md)。

普通任务在一轮交付后可直接继续，Typst 成果由 Hub 验证并保存。见 [ADR 0140](adr/0140-open-delivery.md) 和 [ADR 0141](adr/0141-exported-typst-pair.md)。

## 0. 目标与非目标

**目标**：在一个地方管理论文笔记、外部资料、想法、项目与任务、实验结果、发布内容和个人资产；
把想法通过链接串成报告；把工作派给 Mac 或服务器上的 AI，并支持定时工作流。

**非目标**（至少在 P3 之前）：自己写编辑器、通用多用户智能体编排、多用户与托管服务、完整的 AI 权限系统
（只预留接口，见 [`design/security.md`](design/security.md)）、与飞书双向同步正文、同步第二份 vault。

## 1. 总体结构

```mermaid
flowchart TD
  Clients[Web / CLI / Mac / 浏览器扩展 / 快捷指令] -->|HTTP + 身份| Hub[Hub：授权、审计、模块组装与跨模块协调]
  Hub --> K[Knowledge：知识文档与链接]
  Hub --> W[Work：Project / Task / 讨论 / 显式委派]
  Hub --> E[Execution：Job / Routine / 设备能力]
  Hub --> A[Assistant：对话 / 记忆 / 工具循环]
  Hub --> P[Personal：日历 / 待办 / 操作回执]
  K -->|知识端口| S[Storage：文件、索引、SQLite、日志与产物适配]
  W -->|工作端口| S
  E -->|执行端口| S
  A -->|助手端口| S
  P -->|个人日程端口| S
  S --> MD[Markdown：知识正文]
  S --> DB[SQLite：各模块拥有的结构化表]
  S --> Files[JSONL / 原始日志 / 文件产物]
  Hub <-->|HTTP + Job 协议 2| Runtime[Runtime：本地队列、引擎、可靠交付]
  Editors[外部编辑器] --> MD
```

业务模块互不导入实现。每个模块内部由业务用例组织规则，通过注入的存储、模型或工具端口使用外部能力。
Storage 实现持久化，Hub 完成组装和跨模块协调。共用一个 SQLite 文件是为本地事务服务，不表示各模块可以互读内部表。
跨模块通过稳定 ID、ResourceRef 与公开接口协作，Work 与 Execution 的关联由 Hub 在同一事务内协调。

Foundation 提供 ID 和错误；Platform 提供终端、诊断、下载与升级。Schema 是唯一格式来源，API Client 只负责 HTTP。
网络和进程能力留在应用/适配器中，领域包不做 I/O。Runtime 是独立应用，不能 import Hub，也不要求有 Task 或知识目录。

- **vault 是知识的唯一事实来源**：一个装 Markdown + YAML frontmatter 的普通文件夹，任何编辑器都能改；Lumio 不依赖、不读写任何编辑器的配置。
  用外部编辑器改文件是一直支持但最不正式的用法，正式的编辑方式以后由官方 GUI 提供（ADR 0001、0007、0022）。默认位置 `~/.config/lumio/vault`，安装时可改。
- **一套系统只有一个 Hub**，vault 在 Hub 所在的机器上。这个文件夹可以被任何外部工具（git、Syncthing、iCloud……）同步到别的设备上编辑，
  同步进来的修改等同于人改文件；Lumio 不做自己的同步（ADR 0017、0022）。
- `index.sqlite` 是可重建的知识索引，`refs.bib` 是生成物；`hub.sqlite` 保存身份、执行记录以及 Work/Assistant 业务数据，不能删除后靠 vault 重建（ADR 0014、0025）。
- **知识与工作独立**：知识正文仍由文件负责，数据库任务与项目由 Work 负责；Work 可以在未配置 `LUMIO_VAULT` 时使用。
  Task 描述使用 Markdown 语法，但不因此成为知识笔记；各模块通过 ID 和公开接口协作（ADR 0025）。

## 2. 工程基础

- **一个代码仓库**，数据（vault）不放在仓库里（ADR 0001）。
- **全部 TypeScript，运行在 Bun 上**；开发、测试、CI、发布与人类的 Nix 环境统一使用 `package.json` 的 `packageManager` 指定的 Bun 1.4.4（ADR 0002）。唯一例外是 Lumio `apps/desktop`，用 Swift 实现原生工作台和菜单栏捕获（ADR 0066、0153）。
- CLI、Hub 与 Runtime 编译成**一个程序** `lumio`，以子命令区分 `lumio hub …`、`lumio runtime …`（ADR 0002、0027、0068）。
- **界面语言**（ADR 0028）：面向人的输出默认英文，中文环境用中文。命令行按 `LUMIO_LANG`、`LC_ALL`、`LC_MESSAGES`、`LANG` 的第一个非空值判断（`zh` 开头用中文）；
  后台服务日志固定英文；Hub 的错误说明按请求 `Accept-Language` 选择，`code` 不变、客户端不依赖文字判断；Web 可切换并保存在浏览器。
  文案集中在各 app 的中英两张同键文案表里（测试保证一致）；库代码只抛带 `code` 与参数的错误，由 app 层翻译。不引入 i18n 依赖。开发文档仍用中文。
- **终端输出**（ADR 0028）：着色遵循 `NO_COLOR`、`FORCE_COLOR`，非终端与 `TERM=dumb` 不着色；检查结果分通过、提醒、失败三级，只有失败计入未通过与非零退出码。
- **契约**：`packages/schema` 中的 Zod 定义是数据格式的唯一事实来源；其他语言用 `bun run schema:export`
  导出的 JSON Schema（ADR 0003）。vault 实体用宽松对象（未知字段原样保留），协议用严格对象（未知字段拒绝）。

| 模块 | 职责 | 可以依赖 |
|---|---|---|
| `packages/schema` | 契约 | 仅 zod |
| `packages/knowledge` | 知识规则、解析/补全/链接、论文创建与查询用例；不做 I/O | schema, foundation，已有 YAML/XML 解析依赖 |
| `packages/work` | 数据库项目/任务、依赖、讨论、输入快照、显式委派用例；不做 I/O | schema |
| `packages/execution` | Job 生命周期、设备名称/能力/在线事实、取消与执行有效性、数据库 Routine 计划与历史输入、cron；不做 I/O | schema, foundation |
| `packages/assistant` | 对话、上下文、Agent 循环、工具记录与恢复；通过接口调用模型 | schema |
| `packages/personal` | 个人日历对账、待办状态日志和命令回执；不做 I/O（ADR 0080） | schema |
| `packages/storage` | 各领域的 SQLite、知识文件与索引适配器 | schema 与业务包公开接口 |
| `packages/foundation` | 稳定 ID 与带 code 的基础错误 | schema |
| `packages/platform` | 终端、下载、升级回退、诊断与配对/Hub 检查；显示和版本由应用传入 | schema |
| `packages/api-client` | 调用 Hub 的 SDK | schema |
| `apps/cli` | 唯一程序入口 `lumio`：命令行（联网获取论文元数据、本地知识模式、Hub 客户端），并分派 `hub`、`runtime` 子命令 | api-client, knowledge, storage, foundation, platform, schema；以及 `apps/(hub\|runtime\|web)/src/entry.ts`（ADR 0027） |
| `apps/hub` | API、模块组装、跨模块协调、身份与授权 | 业务包、storage、foundation、platform、schema |
| `apps/runtime` | 设备 daemon，与 Hub 只走 HTTP | execution 的纯计划能力、storage 的日志适配、foundation、platform、schema |
| `apps/web` | 中文 GUI 与静态资源构建，入口 `src/entry.ts`；网页由 Hub 提供（ADR 0027） | api-client, schema |
| `apps/desktop` | Lumio 工作台与菜单栏捕获（Swift，human 客户端，ADR 0066、0081、0153） | 经 HTTP 调用 Hub，经回环连接已配对的浏览器扩展；上传契约用样例校验 |
| `apps/mobile` | 生成 iPhone 捕获快捷指令（收藏 / 问一问，扫码配对），human 客户端 | schema（只在测试中校验请求体） |
| `apps/chrome-ext` | 浏览器收藏与桌面捕获配合 | api-client, schema |
| `apps/feishu-bot` | 飞书入口预留位置 | api-client |

依赖方向由 `bun run lint:deps` 强制。`packages` 不依赖 `apps`。`apps` 之间的唯一例外是 `apps/cli` 可引用其他 app 的 `src/entry.ts`（ADR 0027）。业务包不导入其他业务包实现或具体适配器，不进行文件、网络、SQLite 或进程 I/O（ADR 0025、0080）。

## 3. 存储权威与备份

| 数据 | 权威来源 | 其他格式的作用 |
|---|---|---|
| 知识正文、知识元数据、人的链接 | vault 中 Markdown + frontmatter | index.sqlite / refs.bib 可重建 |
| Project / Task / 描述 / 讨论 / 依赖 / 委派关联 | hub.sqlite 中 Work 表 | 描述采用 Markdown 语法；外部编辑的是带版本副本，任务结局与交接经 Lumio 修改 |
| Job / Routine / 输入计划 / 设备能力 | hub.sqlite 中 Execution 表 | Runtime 本地 SQLite 保存队列、结果与归档待交付记录 |
| 助手对话 / 轮次 / 工具状态 / 显式记忆 | hub.sqlite 中 Assistant 表 | 模型供应商的会话不是本地权威 |
| 执行过程、原始输出、附件 | 有格式版本的 JSONL / 原始日志 / 文件 | SQLite 保存归属、摘要、大小和 staged/ready 状态；日志不决定任务当前状态 |

正文用 Markdown 语法，不意味着每个业务对象必须对应一份知识文件。JSON 用于配置、快照和接口，JSONL 用于逐行过程记录与分段交付；
二者都不作为反向修改 Task 状态的控制入口。知识目录单独备份；业务库必须连同其引用文件做一致性快照并验证清单，不能删除重建。
`lumio check` 报告遗留的 Task、Project、Routine 工作笔记，文件由人自行移走或删除。

## 4. 分册

工作台的修订、证据定位、委派和评估导出见 [ADR 0094](adr/0094-agent-workbench-contracts.md)。受管交付由 Hub 使用 GitHub App 身份，同一台设备可以用一个 Runtime 开发并检查提交（[ADR 0095](adr/0095-hub-owned-github-delivery.md)）。

| 分册 | 内容 |
|---|---|
| [`design/knowledge.md`](design/knowledge.md) | vault 目录、实体类型、元数据补全、citekey、链接与 AI 区块、外部资料与 Inbox、自动提交、搜索 |
| [`design/work.md`](design/work.md) | 数据库项目与任务：任务模型、交接计划、通知、提问与验收、CLI |
| [`design/execution.md`](design/execution.md) | 执行器与 Job、日志与托管文件、数据库 Routine |
| [`design/assistant.md`](design/assistant.md) | 内置助手、连续交流、后台研究与统一发言 |
| [`design/context.md`](design/context.md) | 发言现场、只读回忆、模型请求预算、版本恢复、可编辑工作记忆、共同写作与统一接收 |
| [`design/personal.md`](design/personal.md) | 个人日程、待办与生活日志契约（ADR 0080） |
| [`design/hub.md`](design/hub.md) | Hub 的职责、运行数据存放与备份、部署与安装 |
| [`design/web.md`](design/web.md) | Web 工作台 |
| [`design/security.md`](design/security.md) | AI 协作与权限、身份与令牌、审计、私密实体、敏感信息审查、委派的安全底线 |

**体积上限**（ADR 0036）：本文件和每个分册各不超过 15 KB（约 5000 个汉字）。超出说明混进了功能细节，在造成超出的 PR 里精简；
做不到时告诉人类。阶段与进度不写在这里，见 [`tasks/README.md`](tasks/README.md)。

## 5. 流程

- **什么时候写 ADR**（ADR 0036）：只有架构级决定才写——改 `packages/schema` 契约或协议、改模块边界或依赖方向、
  改权限或安全模型、改存储格式或需要迁移数据、改发布包格式或升级兼容、或者认真否决过有分量的备选方案。
  拿不准时问两个问题：半年后会不会有人问"为什么不用另一种做法"？改回来要不要迁移数据或改契约？两个都是"否"就不写。
- **不写 ADR 的改动**：改变现行规则但没有争议的（默认值、新增命令选项等）直接改本文件或分册，标任务或 PR 编号；
  不改变任何规则的（加按钮、改样式、修 bug、模块内部重构）只写任务说明或 PR 描述，设计文档不动。
- **设计文档只写规则与边界**：不写界面交互细节、完整命令表（以 `--help` 和代码为准）、实现步骤和进度。
- **ADR 生命周期**（ADR 0013、0107）：改契约前先写 ADR。负责人可自行起草、采纳与实施，无需单独审批。
  `Proposed` 为草案，`Accepted` 修订留记录，`Implemented` 及已实现小节定稿，变更写新 ADR。
- **同一工作树单会话写入，独立 worktree 与独立分支允许并行开发和测试**（V0-0）；用 `git fetch` 更新远端引用，从明确的已提交版本建立干净的工作树，不触碰其他会话的未提交改动。测试状态、数据库、端口与客户端目录隔离；部署、服务重启、发布等共享操作串行协调。结束时检查、提交并推送自己的改动，安全归档不再使用的 worktree；完整规则见 AGENTS.md 第 10 条。
- **主线开发**：功能分支在本地检查通过（以及安排了的 review）后直接合入 `main`，CI 在 `main` 上运行，失败时修复或 revert（PR #188）；由谁 review、何时合并由 Lumio 交接计划或人类安排，没有安排时按 `AGENTS.md` 第 9 条的默认流程（ADR 0049）。本机仅部署到日常实例 7420，始终从主线构建，人类在合并后的主线上验收。正式发布使用主线上已验收提交的 `v*` 标签。见 [主线开发与本机部署](local-deployment.md)。
- **分工**：习惯上后端 Codex、前端 Claude，`packages/schema` 默认由 Claude 起草；这是默认习惯，不是委派规则（AGENTS.md、ADR 0049）。
- **任务说明**（`docs/tasks/`）：一个纵向切片一份，承载这个切片的具体需求；写明要读哪些分册；PR 合并时把实现了的 ADR 小节标为已实现。

## 旧节号对照

2026-11-06 之前的 ADR 与任务说明按旧节号引用本文件（ADR 0036 拆分前）：

| 旧节号 | 现在的位置 |
|---|---|
| 0、1、2 | 本文件第 0、1、2 节 |
| 3.0 | 本文件第 3 节 |
| 3.1–3.5、4.3、4.4 | [`design/knowledge.md`](design/knowledge.md) |
| 4.1、4.2、4.5 | [`design/hub.md`](design/hub.md) |
| 4.2.1、4.6 | [`design/execution.md`](design/execution.md) |
| 4.7 | [`design/work.md`](design/work.md)；Routine 与设备在 [`execution.md`](design/execution.md)，助手在 [`assistant.md`](design/assistant.md) |
| 4.8 | [`design/web.md`](design/web.md) |
| 5、6 | [`design/security.md`](design/security.md) |
| 7 | 本文件第 5 节 |
| 8（阶段） | [`tasks/README.md`](tasks/README.md) |
