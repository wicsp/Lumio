# Lumio

个人研究工作台：论文笔记、想法、项目/任务、实验结果，以及在多台设备上给 AI 委派。

## 系统怎么运行

一套 Lumio 由一个 Hub 管理。浏览器、CLI 和捕获客户端连接 Hub。Hub 保存任务、决定授权，把 Job 派给已配对设备上的 Runtime。Runtime 在设备上运行程序并交回结果。知识正文保存在独立的 Markdown vault，任务和执行状态保存在数据库。

普通开发只需在每台参与执行的设备上配对一个 Runtime。当前版本的受管 Git 交付另有设备要求，见[执行设计](docs/design/execution.md)。

## 从哪里改

| 要改的行为 | 代码入口 |
|---|---|
| 项目、任务、派给谁、何时验收 | [Work](packages/work) |
| Job 生命周期、设备能力、例行任务 | [Execution](packages/execution) |
| 笔记、资料、搜索与引用 | [Knowledge](packages/knowledge) |
| 助手对话、记忆、工具循环 | [Assistant](packages/assistant) |
| 日历、待办、个人操作回执 | [Personal](packages/personal) |
| 授权、HTTP、跨模块协调 | [Hub](apps/hub) |
| 在设备上运行 Agent、准备工作树、执行项目操作 | [Runtime](apps/runtime) |
| 工作台、命令行和捕获入口 | [Web](apps/web)、[CLI](apps/cli)、[Mac Capture](apps/desktop)、[浏览器扩展](apps/chrome-ext)、[iPhone 快捷指令](apps/mobile) |
| 请求和回执格式、客户端调用、数据读写 | [Schema](packages/schema)、[API Client](packages/api-client)、[Storage](packages/storage) |

完整依赖方向和存储归属见[现行设计](docs/DESIGN.md)。开发流程见[仓库规则](AGENTS.md)，部署与使用说明见[文档导航](docs/README.md)。

## 安装

支持 macOS arm64、Linux x64/arm64。首次安装需要 OpenSSL 3、jq 和带签名清单的正式发布。

```sh
curl -fsSL https://raw.githubusercontent.com/wicsp/Lumio/main/install.sh | sh
```

程序装到 `~/.local/bin`；按终端提示把它加入 PATH。默认单机模式会配置 Hub、本机执行器和 CLI，
vault 默认在 `~/.config/lumio/vault`，可用 `lumio hub setup --vault /已有的笔记目录` 指定。
安装可重复运行，CLI 配置文件会自动更新，令牌不显示在终端。
指定已有 vault 也可以只运行一行：

```sh
curl -fsSL https://raw.githubusercontent.com/wicsp/Lumio/main/install.sh | sh -s -- --vault "/已有的笔记目录"
```

安装脚本会尝试从终端询问设置；没有终端时使用已有配置或默认值，并打印实际配置与修改方法。
`setup` 和 `install-service` 须用安装后的独立程序运行，源码入口会拒绝安装后台服务。

服务器模式（Hub 与 vault 在服务器上）：

```sh
curl -fsSL https://raw.githubusercontent.com/wicsp/Lumio/main/install.sh | sh -s -- --server
```

设置监听地址与对外地址，HTTPS 交给反向代理，见 [Caddy 示例](infra/README.md#caddy-反向代理)。
没有公网地址时，Tailscale 是一种办法；检测到已安装时 setup 可以帮助配置。
加执行器：在已配置的 CLI 上运行 `lumio runtime add <名称>`，到那台机器上运行它打印的一行命令。
装好后用 `lumio doctor` 检查，用 `lumio selftest` 以真实 agent 验证；已有安装用 `lumio upgrade` 升级。

只下载程序或指定版本：在安装脚本参数里使用 `--no-setup` 或 `--version vX.Y.Z`。
后台服务、日志与手动安装见 [macOS](infra/launchd/README.md)、[Linux](infra/systemd/README.md)。
知识正文可用任意 Markdown 编辑器编辑；Task/Project 描述通过带版本副本编辑，状态与负责人通过 Lumio 修改。
内置助手的模型配置与记忆命令见[助手说明](docs/assistant.md)。

## 源码开发

```sh
bun install
bun run check:changed  # 日常提交前按影响范围检查，加 --plan 可预览
bun run check          # 类型检查 + 依赖边界检查 + 测试
bun run schema:export  # 把契约导出为 JSON Schema（packages/schema/json/）
```

Web 工作台随 Hub 提供：安装后打开 `http://127.0.0.1:7420`（或 Hub 对外地址）；源码启动用 `bun apps/cli/src/main.ts hub serve`，使用 `lumio login-code --name web` 配对。只想先看看界面，可以在仓库根目录运行 `bun run demo:web`（临时 Hub 与合成数据）。配置见 [Web 使用说明](apps/web/README.md)。
