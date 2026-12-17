# Hub：职责、存放与部署

> 现行设计分册，只写现在生效的规则；总览、跨模块规则与写法见 [`../DESIGN.md`](../DESIGN.md)。

## 工作台连续输入（ADR 0125）

- 主对话分开受理与启动。工作台先在本机按 Hub 和凭据隔离暂存原话与附件。Hub 按主对话分配递增序号，保存发送现场和原请求号。相同用户的同号同载荷返回原回执，异载荷冲突。附件单独按槽确认，重试不重新提交已确认槽位。
- 在线工作台按顺序启动已收齐材料的输入，沿用单轮流式执行。关闭页面不停止已启动轮，未启动项待工作台恢复后处理。按请求号撤回等待项或停止指定运行，不因丢失连接重复执行。旧单轮客户端仍可直接发言。
- 仅本人可在当前主对话查询受理、上传进度与关联轮次。按序号分页或按请求号核查，默认不返回原话和现场。随对话删除清理，保留请求墓碑。退出登录清空该凭据下的本机待送。

## 全局讨论（ADR 0126）

- 工作台全局侧栏独立于横向纸页，默认按主对话时间显示，可筛选当前书桌、桌上材料和正在处理的工作。草稿保留原现场，输入框可切换目标。晚到的回答不抢占当前阅读位置，未展示的页面操作按回执说明。
- 本人可在当前主对话按轮次向前翻阅。投影只包括可见问答、来源标识、时间、状态及页面展示结果。按请求号和角色关联回复，保留新发言原文。返回临时桌时在最近的轮次中按原书桌恢复上下文。明确引用仅作为有界的资料，不能授权执行，模型请求前重新校验可见性。

## 收集（ADR 0101）

- 浏览器扩展、Mac Capture 和 iPhone 快捷指令通过统一接口提交所见。每次收集有独立状态与结果，Hub 用有界并发执行。转写等待释放收集名额。
- 收集通过端口取得网页、论文信息和音轨。视频优先用已有字幕，取不到时才交给支持该平台的执行器。转写失败保留已取得的信息，内部转写 Job 不进入全局待处理。
- Hub 将收集结果交给 Assistant 推断意图，沿用知识、工作和个人模块的写入边界。收集和推断独立于主对话轮次。
- 各入口入库时由 Agent 根据采集内容生成简洁标题。资料正文的来源信息保留从网页或平台获取的原始标题。有原始标题且 Agent 无法命名时，沿用来源标题。

## Hub 的职责（ADR 0007、0014）
- **程序写入的唯一裁判**：修改已有内容的程序写入（接受提议、更新程序字段）必须经过 Hub，没有 Hub 时不能用。
- **人可以直接改文件**：Hub 监听 vault，自动补全并重建索引；frontmatter 不合法时提醒人，不拒绝、不覆盖人的改动。
- 新建笔记和补全元数据（`lumio new`、`lumio sync`）不需要 Hub，性质等同于人新建文件。
- 知识查询两种模式都支持：设置 `LUMIO_HUB_URL` 时走 Hub，否则直接读本地 vault；规则与用例在 Knowledge，文件和索引在 Storage，两边共用。
- 数据库 Work/Assistant 经 Hub 使用；未配置知识目录时 Hub 不启动文件监听，知识查询给出未配置说明（ADR 0025）。

## 存放

- Hub 的运行数据放在 `~/.local/share/lumio/`（可配置），**不在 vault、不在同步目录里**：
  `index.sqlite`（派生索引，可重建）、`hub.sqlite`（身份、令牌、提议、审计、Job、数据库 Work 和 Assistant，需要备份）。
  `lumio hub backup <目标文件>` 仍提供旧数据库单文件备份；完整业务备份用 `lumio hub backup business <新目录>`，
  以数据库一致性快照确定 ready 托管文件，复制文件并生成校验清单（ADR 0014、0016、0025）。
- `lumio hub backup verify <目录>` 校验清单、数据库和引用文件；`lumio hub restore business <备份目录> <新状态目录>` 只恢复到新目录。
  拒绝缺失或被篡改的文件、重复清单与符号链接，不覆盖已有状态。知识目录与安装配置单独备份，索引可重建（ADR 0025）。
- 图床是 Hub 范围的私有安装配置，写入状态目录的 `image-hosting.json` 并随安装配置备份。上传适配器内置在 Hub 中，外部图床保管图片对象（ADR 0073）。
- Hub 与离线数据脚本通过同一业务目录的 SQLite OS 租约互斥；进程崩溃自动释放锁，不删除锁文件或凭 PID 猜测锁失效。

## 部署（ADR 0007、0017、0021、0022）
- **两种模式，都只有一个 Hub**：
  - **单机模式（默认）**：Hub、vault、执行器在同一台机器（macOS 或 Linux），Hub 只听 `127.0.0.1`，不需要任何网络配置。
  - **服务器模式（标准）**：Hub 与 vault 在服务器上，像普通自托管软件一样部署；其他机器作为 CLI 客户端和执行器主动连接 Hub。
- **网络由部署者负责**：Hub 只讲 HTTP；监听地址（`LUMIO_HUB_LISTEN`）与对外地址（`LUMIO_PUBLIC_URL`）由部署者设置，
  HTTPS 推荐放 Caddy 等反向代理（文档有示例）。非本机监听且对外地址是 `http://` 时只警告、不拒绝。
  Tailscale 等私有网络是补充：`setup` 检测到时可以帮忙填对外地址，核心代码不依赖它。
- **安装**（ADR 0021、0027、0063、0068）：打 `v*` 标签时 CI 为每个平台发布只含一个 `lumio` 的压缩包（嵌入 Web 资源）和 Ed25519 签名清单。
  `install.sh` 用 OpenSSL 3 与 jq 验签、读取平台与版本，核对文件大小及 SHA-256，安装到 `~/.local/bin`。
  再运行 `lumio hub setup`（可重复运行；`--server` 为服务器模式）：vault 路径、身份、CLI 配置文件 `~/.config/lumio/config.json`、
  Hub 与本机执行器的后台服务（macOS：launchd；Linux：systemd 用户服务；服务命令为 `lumio hub serve`、`lumio runtime serve`，进程仍分开）。Web 由 Hub 在自己的地址上提供，没有单独的 Web 服务（ADR 0027）。
  加执行器：`lumio runtime add <名称>` 生成一次性配对码（10 分钟、一次有效），那台机器上 `lumio runtime join` 换取令牌并装好后台服务；
  客户端配对码优先返回 Hub 对外地址，未配置时返回供本机客户端使用的地址（I1-7a）。另一台机器上的 CLI 用 `lumio login`。`lumio doctor`、`lumio runtime doctor` 检查安装（含 Web 服务与助手配置）；`lumio selftest` 用真实 agent 和数据库任务验证关键路径。
  `upgrade` 从签名清单安装目标版本（默认最新），并将服务文件改为调用 `lumio`；相同版本且服务已正确配置时无需下载安装包。
  Hub 机器上，本机 Runtime 声明 `self_update` 时 `upgrade` 与 `deploy-local` 只重启 Hub，Runtime 空闲后自己重启；远端 Runtime 跟随 Hub 的期望版本自动更新，见 [execution.md](execution.md#runtime-版本与自动更新adr-0063u1-0)。
  Hub 在状态目录 `updates/` 保存供 Runtime 下载的更新产物，只保留当前与上一个期望版本；正式版本由 Hub 从 Releases 取来缓存，开发构建由 `deploy-local` 交叉编译、签名后写入（ADR 0063）。
  Nix 以后作为另一种安装方式。作者自己的用法见 `docs/personal-setup.md`。
- 只信任配置过的反向代理传来的客户端信息。
- 飞书 Bot 用官方 SDK 的长连接，不需要公网回调地址。

## HTTP 接口

- [Personal](personal.md) 的私密提议载荷绑定所有者和对话。命令结果区分提议进度与 CalDAV 写入进度。
- human 与 agent 使用 `/v2` 模块路径。知识查询是 `/v2/knowledge/search`、`/v2/knowledge/notes/<ref>` 与 `/v2/knowledge/check`；状态与身份从 `/v2/system` 读取，Job 与设备从 `/v2/execution` 读取，提议从 `/v2/approval` 读取与决定。
- 客户端与 Runtime 配对在 `/v2/setup`。设备的 Job 协议与高权限消息见 [Execution](execution.md#job-协议与执行边界adr-0019002000250068)。

## AI 配置与原生会话状态（ADR 0041、0042、0047）

- Hub 的 AI 配置与原生组合适配器使用新增业务表保存 Profile、Connection 私有 API 密钥、冻结绑定、交付和事件回执；API 客户端只拿不含凭据的视图。Runtime 原生状态、官方认证与事件 outbox 单独保存在执行器私有目录，不由 Hub 重建。
- 原生通道使用 runtime 身份。协商支持后，连接授权状态通过关联的命令回执返回且不持久化设备码；变更仅限连接所有者。MCP 是独立范围凭据，不能复用普通 Hub 接口。业务备份仍需一致性快照，原生认证按设备私有数据另行保护。
- 本机只部署到日常实例 7420。更新前备份，原位更新时保留业务库、配置、凭据和已有功能。隔离测试使用合成数据与临时端口，见[本机部署流程](../local-deployment.md)。

GitHub 连接属于实例，由所有者在「设置 → GitHub」管理。仓库选择属于项目，Hub 在保存时复核 GitHub 授权、仓库稳定 ID 和项目修订号。实例断开停止其绑定项目的新交付。见 [ADR 0097](../adr/0097-self-service-github-connection.md) 和 [ADR 0098](../adr/0098-instance-github-repository-selection.md)。

## 独立研究执行（ADR 0127）

主助手 PUT 接受可选 parallel，保存前检查设备、模型和登录代次。parallel_binding 保存授权起始序号和版本，parallel_research 唯一约束 conversation 与 seq 及来源 turn。只在新执行启动时创建只读工作，不按自然语言分类。复用 reading worker 的账号与设备准入、临时沙箱及 outbox。领取和交付时复核租约、来源、当前授权与输入摘要。未领取的工作最多等待十分钟。变更绑定、撤权、取消或来源失效时拒绝交付，未知状态不自动重试模型。讨论只返回本人主对话的已确认结果和运行状态。
