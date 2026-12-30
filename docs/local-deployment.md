# 主线开发与本机部署

从最新的 `origin/main` 建立功能分支。按 AGENTS.md 第 8、9 条完成本地检查和已安排的独立 review 后合并。GitHub Actions 在后台完整检查 PR 和主线。默认合并后直接部署并验收，无需等待、轮询 CI。若发现失败，合并者修复或撤回对应 PR。含不可逆数据迁移时先交回人确认。测试只用合成数据与独立目录、端口。

## 日常默认入口（ADR 0154）

在功能分支执行 `bun run check:changed --plan` 预览，执行 `bun run check:changed` 检查。范围包括从分叉点到当前工作树的变化和未跟踪文件，改名同时考虑原路径。通过后合并，使用本次合并的完整提交 ID，例如在新建的干净主线工作树里核对 `git rev-parse HEAD` 与 PR 合并结果一致后运行以下命令。只需预览时加 `--dry-run`，不连服务器、不安装。

```sh
bun run scripts/deploy-local.ts --mio --changed --expected-main="$(git rev-parse HEAD)"
```

部署取该提交与第一父提交的差异，适用于 merge commit 或单次 squash。只使用本次合并的 SHA，不能把它替换成其他人的新提交。主线移动、快进多个提交、补发多个 PR 时，核实累计变更后用显式目标并固定新的主线 SHA。不确定时扩大检查与发布范围。

| 改动 | 本地检查 | 日常部署 |
|---|---|---|
| 文档、规则、测试 | 差异或对应测试 | 无 |
| 桌面图标打包、Info.plist | 原生图标往返验证与安装测试 | 只签名安装 Lumio |
| 桌面客户端 | Swift、请求样例与安装测试 | 只安装 Lumio |
| Web 样式和文案 | 页面及翻译用例 | 只部署包含 Web 的 Hub |
| Hub 或 Web 代码 | 对应类型检查与测试 | 只部署 Hub |
| Runtime | 类型、依赖和 Runtime 测试 | 联合发布 Hub 和 Runtime |
| 契约、共享构建、未知输入 | 全仓检查 | 联合发布，契约和桌面改动同时覆盖桌面 |
| 扩展、移动端 | 对应端测试，另按设备说明验证 | 不自动推送到个人设备 |

多类变更取并集。网页和桌面共用的 `apps/web/src/icons.ts` 会同时触发 Web 与桌面，单改桌面图标打包不会触发服务器。修改 Swift 中的文案仍需编译验证。已知额外依赖应补充测试。带 `--mio` 时若计划只有桌面，脚本不会访问 Mio。早期仍在 macsp 托管 Hub 的环境省略 `--mio`。

## 指定发布目标

- `--desktop-only` 从主线导出、构建并签名，核对主线未移动后在安装锁内替换 `~/Applications/Lumio.app`，启动失败恢复旧包。无需本机 Hub 或 SSH。
- `--mio --hub-only` 只构建服务器程序。脚本核对已发布的 Runtime 提交至目标主线的全部改动，不能确认兼容时停止。若有遗漏的 Runtime 改动，先完成全量检查，再联合发布。Hub 保留业务快照、可用空间检查、空闲检查与回滚。Mio 不要求 Runtime 队列空闲，不重启 Runtime，不替换更新索引和签名包。验收检查新 Hub 与原 Runtime 的新心跳。
- `--mio` 单独使用保留原有 Hub 与 Runtime 联合发布语义。加 `--desktop` 才额外安装桌面。联合发布后只保留最近两个 Runtime 目标对应的包。以下原有部署细节适用于联合发布。

所有模式均可使用 `--expected-main=<完整 SHA>`，自动选择目标时必填。Hub 与 CLI 版本可用 `lumio --version` 查看，独立的执行器版本用 `lumio runtime --version` 查看。正式发布仍统一版本。

## macsp 的本机 7420 部署

在 macsp 上以 LaunchAgent 所有者身份，从仓库运行：

```sh
bun run scripts/deploy-local.ts
```

脚本串行部署 7420，从最新 `origin/main` 导出独立源码目录，用仓库固定的 Bun 构建带 Web 资源的统一程序。它验证业务快照，备份现有程序、服务定义、Hub 安装配置与 Runtime 状态，再把已验签的文件从同目录原子换入。随后只重启 Hub，核对 `/health` 版本、首页、JS、CSS 和本机 Runtime 的新心跳及期望版本确认。验收失败时脚本原子还原备份的旧程序并再次验收；业务数据保留在现有状态目录。备份位于 Hub 状态目录下的 `deploy-backups/`。

只要求 Hub 助手没有活跃轮次；Runtime Job 可以继续执行。脚本不重启 Runtime，支持 `self_update` 的本机 Runtime 发现磁盘程序变化后自行等空闲重启，远端受管 Runtime 下载、验签、预检后等空闲替换。脚本输出各台机器的版本、策略和当前状态，不等更新完成。`--allow-active` 保留为兼容参数，已不再需要。旧 Runtime 会提示需要一次手动升级以启用自更新。涉及数据迁移时先单独确认迁移和恢复方案。业务备份、vault 与安装配置的边界见 [Hub 部署与备份](design/hub.md#存放)。

开发构建按已登记的 `managed` Runtime 平台交叉编译，签出 `manifest.json` / `manifest.sig`，原子发布到 Hub 状态目录 `updates/<版本>/`；只保留当前与上一版本。构建密钥保存在 `~/.config/lumio/build-signing/private.pem`（0600），不存在时自动生成，公钥为同目录 `public.pem`，脚本只打印公钥路径和 SHA-256 指纹。远端第一次使用开发构建时，将公钥交给那台机器，运行 `lumio runtime trust-build-key --file <公钥文件>`，与 Hub 输出核对后输入完整指纹；私钥不复制给 Runtime。未信任时显示 `blocked / untrusted_build`，信任后下一轮自动重新检查。正式发布密钥与本机构建密钥分开（U1-2～U1-5）。

回退代码时，先将 revert 合入 `main`，再运行同一脚本。脚本遇到部署锁时，先确认持锁部署已经结束；异常退出留下的锁可在确认后删除。

对外发布时，人类在日常实例上验收后，从 `main` 上已验收的提交推送正式 `v*` 标签。Release workflow 校验提交属于主线，重跑全量检查并创建 GitHub Release。带预发布后缀的版本标为预发布，不成为 Latest。

## 在 Web 设置笔记图床（K5-0）

打开「设置 → 数据 → 图床」。使用 Cloudflare R2 时选择 R2，填写：

- S3 上传地址 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`（有区域限制时使用控制台给出的地址），区域 `auto`，以及现有存储桶名称。
- 通过 R2 控制台生成仅限该桶的对象读写凭据，填写 Access Key ID 和 Secret Access Key。
- 图片访问地址前缀使用现有 uPic 的 HTTPS 交付域名。桶根直接映射到交付域名时，前缀无需包含桶名。对象路径前缀可用 `lumio`，也可与现有图床的目录结构一致。

保存后按提示刷新页面。打开一个公开可编辑的知识笔记，选择或粘贴一张 PNG，确认编辑器插入 Markdown、图片可显示并且刷新后仍可访问。只想预览旧图片时，在预览来源中填现有域名并保留「关闭上传」。

自建内网 MinIO、WebDAV 等必须提供带有效 TLS 证书的上传地址，并由部署者在 Hub 服务环境中用 `LUMIO_IMAGE_HOSTING_PRIVATE_ORIGINS` 显式列出需要访问的 HTTPS 来源（逗号分隔）。WebDAV 的目标父目录需已存在。自定义 HTTP 的凭据、表单额外字段和查询参数均只写入 Hub。

`image-hosting.json` 在 Hub 状态目录中，按 `0600` 保存。部署备份保留这份安装配置。图片文件由图床保管，使用图床自己的备份策略。

## Mio 的 NixOS 部署

日常 Hub 已迁移到 Mio 时，开发机通过 SSH 发布新版本，Mac 继续运行执行器和 Lumio。

### 可选的跨机 API 精读

默认只使用 Hub API 和已绑定的主助手 Codex。需要在其他机器发起 API 请求时，先在该 Runtime 配置 `LUMIO_READING_API_BASE`（HTTPS 或本机回环的 OpenAI 兼容 API 基地址）、`LUMIO_READING_API_MODEL`、可选的 `LUMIO_READING_API_KEY` 和 `LUMIO_READING_API_REVISION`（默认 1，换凭据时递增）。在 Hub 的 `LUMIO_READING_API_TARGETS` JSON 数组中列出允许的 `owner` 和 `runtime`（均为 actor ID）、`model`、`fingerprint`。指纹取 Runtime 登记中的 `reading_api_fingerprint`，等于按顺序将基地址、模型、修订字符串组成数组，用 JSON.stringify 序列化后计算的 SHA-256 小写十六进制。需先核对预期配置。两端重启生效。只给可信设备授权。撤销时移除对应项，运行中的请求可能已送达服务商。

### 部署快照

Mio 部署通过外网和本机验收后，在部署锁内轮换 `deploy.XXXXXXXX/business`。保留最新五份和最近七个有部署的 UTC 日各最后一份，另保留本次快照及在部署目录标有 `.keep` 的快照。自动清理前再次验证最新两份，校验失败则跳过清理。人工备份、非标准目录及独立的 vault 不参与轮换。

### 运行与部署

正式 vault 位于 Mio 的 `/var/lib/lumio-mio-trial/vault`，Git 元数据在其中的 `.git`。知识文件和 Git 历史从 Mio 管理，业务数据通过 Hub 的业务备份命令备份。

从装有仓库固定 Bun 版本的开发机运行：

```sh
bun run scripts/deploy-local.ts --mio
```

自动化执行已批准的提交时，把完整提交 ID 传给 `--expected-main=<commit>`。脚本在构建前和签名前各获取一次远端主线。主线发生变化时停止，并显示已批准的提交与当前提交（ADR 0090）。

脚本使用已有的管理员 SSH 别名 `mio`，验证主机密钥。需要改用已配置过主机密钥的公网地址时，通过 `LUMIO_MIO_SSH_HOSTNAME` 指定。脚本从最新 `origin/main` 构建带 Web 的 Linux x64 程序，并发布 Linux x64 和 Apple Silicon 的签名更新包。Mio 已登记的受管执行器若还有其他受支持架构，脚本也为这些架构构建签名包，包括当前离线的设备。

Mio 用现有的 Nix 动态加载器和 systemd 单元运行 Hub、Mio Runtime 与 HTTPS 代理。应用部署持部署锁，校验传输哈希并验证业务快照，备份前和切换前各等待 Hub 助手和 Mio Runtime 连续两次空闲。持续忙碌时保留原版本。代理保持运行，Hub 收到停机信号后暂停接收新聊天生成，给在途回复最多 15 秒收尾。脚本核对回环和公网 HTTPS 的版本与资源，并等待 Mio Runtime 上报新版本。失败时恢复旧程序和期望版本并重新验收。Mio 的部署备份在 `/var/lib/lumio-mio-trial-staging/` 下，各次部署使用独立目录。

上传前，脚本在部署锁内按本机构建大小和 Mio 数据目录估算峰值空间，并为非特权服务预留 512 MiB。切换版本前再次核对余量。不足时保持现有版本。正常退出或报错退出时只移除本次传输和解压的安装文件，保留业务备份和旧更新索引。

受管执行器独立连接 Mio，由设备管理员用 `lumio runtime trust-build-key` 核对并信任开发机的构建公钥后，设备按现有机制更新。用 `--mio --desktop` 可同时在开发机签名安装 Lumio（`~/Applications/Lumio.app`），需 Xcode 和已有的签名身份。程序更新使用上述部署命令，系统配置变更按 NixOS 的系统流程处理。

## 在 Web 设置资料抓取代理（I1-3b）

打开「设置 → 收藏与捕获 → 资料抓取代理」（在「高级」里展开），选择「使用自定义代理」，填入 Hub 所在机器可访问的地址，例如 macsp 本地代理的 `http://127.0.0.1:7890`。HTTP 和 HTTPS 网址都使用这个代理。`NO_PROXY` 可选，用逗号分隔直连目标。保存后可立即重试抓取。选择「跟随 Hub 服务环境」可恢复下文的部署配置。

Web 设置保存在 Hub 状态目录的私有 `capture-proxy.json` 中，随安装配置备份。代理凭据可能包含在该文件中，保持文件权限为 `0600`。

## macsp 上用服务环境设置抓取代理（I1-3a）

在运行 Hub 的 macsp 用户下，编辑 `~/Library/LaunchAgents/io.lumio.hub.plist`，把下面的键加入已有的 `EnvironmentVariables` 字典。将示例地址换成 macsp 上受信任的 HTTP 或 HTTPS 代理监听地址。`HTTPS_PROXY` 用于 HTTPS 网址，`HTTP_PROXY` 用于 HTTP 网址，两者可以指向同一个 `http://` 代理。`NO_PROXY` 可选，填逗号分隔的直连目标。

```xml
<key>HTTPS_PROXY</key><string>http://127.0.0.1:7890</string>
<key>HTTP_PROXY</key><string>http://127.0.0.1:7890</string>
<key>NO_PROXY</key><string>localhost,127.0.0.1</string>
```

在 `~/.config/lumio/hub.env` 同步写入同名的 `KEY="值"` 项，以便日后 `lumio hub setup` 重建 plist 时保留。两个文件都保持 `0600`。等待活跃工作结束后，校验并重新加载 LaunchAgent，使服务读到新环境。

```sh
hub_plist="$HOME/Library/LaunchAgents/io.lumio.hub.plist"
hub_domain="gui/$(id -u)"
plutil -lint "$hub_plist" &&
  launchctl bootout "$hub_domain" "$hub_plist" &&
  launchctl bootstrap "$hub_domain" "$hub_plist"
curl --noproxy '*' -fsS http://127.0.0.1:7420/health
```

通过代理抓取时，由代理解析域名，Hub 每跳检查网址，仍会拒绝写在网址里的内网 IP、`localhost` 和 `.local` 等。命中 `NO_PROXY` 或该协议未配置代理时，Hub 解析域名、检查所有返回地址并连接通过检查的地址。macOS 系统代理和终端里的临时 `export` 不会替 LaunchAgent 配置这些值。

## 在收藏夹为 B 站视频补字幕（I1-4）

浏览器插件取到的 B 站字幕（含平台的 AI 字幕）直接入库。启用下面的配置后，插件只取到简介时，或在收藏夹粘贴 B 站视频链接时，Hub 把转写交给指定执行器。支持普通 BV、AV 视频与指向这些视频的 b23.tv 分享链接。多 P 视频按链接的 `p` 处理，未指定时取第一 P。

1. 在执行器的服务账号下安装 [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) 和 [FFmpeg](https://ffmpeg.org/download.html)，并选择转写方式。
   - **Groq 转写**。确保服务的 PATH 能运行 `curl`、`ffprobe` 和 `python3`。通过密钥管理注入 Groq API Key 到执行器账号独享的 `0600` 文件 `~/.config/lumio/credentials/bilibili-groq`，文件只含密钥。也可用环境变量 `BILIBILI_GROQ_API_KEY_FILE` 指向受保护的凭据文件。执行器将音轨上传到 Groq `whisper-large-v3-turbo`，大于 25 MB 的音轨会先压缩。Groq 返回限流等错误时收藏会失败，可从收藏夹重试。
   - **本地转写**。未配置 Groq 凭据时，在执行器上安装 [whisper.cpp](https://github.com/ggml-org/whisper.cpp#quick-start)，确认服务的 PATH 能运行 `whisper-cli`，并准备一个支持中文的多语言 Whisper 模型。脚本默认读取 `~/.local/share/whisper/ggml-large-v3-turbo.bin`，可用执行器环境变量 `WHISPER_CPP_MODEL` 指定其他模型。
2. 将 [bilibili-transcribe.sh](../apps/hub/scripts/bilibili-transcribe.sh) 安装到执行器上的固定绝对路径，并设为可执行。把其路径追加到执行器 `LUMIO_RUNTIME_ALLOWED_COMMANDS` 的绝对路径列表，保留原有条目。等执行器空闲后载入服务配置。执行器沿用自身代理环境。需要登录且有权访问的视频可在执行器设置 `BILIBILI_COOKIES_FILE`，指向该服务账号持有的私有 Netscape 格式 Cookie 文件。
3. 在 Hub 服务环境中设置下面两个值，改成实际登记的执行器名和它机器上的脚本绝对路径。通过该环境的正常服务配置流程载入。

```sh
LUMIO_BILIBILI_TRANSCRIPTION_RUNTIME=macsp
LUMIO_BILIBILI_TRANSCRIPTION_COMMAND=/absolute/path/bilibili-transcribe.sh
```

收藏会显示处理中，关闭页面后仍会继续。已安装的插件可能仍提示只取到了简介，可到收藏夹看转写进度。完成后在资料页的「查看存档文本」里查看带时间戳的字幕。失败可在收藏夹重试或粘贴字幕。单次处理一 P，下载上限为两小时和 128 MiB。脚本退出时清理临时音频。Job 归档和资料原文包含字幕文本。已绑定资料摘要模型时，原文仍按现有摘要设置处理。

## 项目操作执行器（ADR 0090）

项目设置里的「项目操作」只列出 Runtime 已登记的入口。安装管理员通过执行器的私有环境设置
`LUMIO_PROJECT_OPERATIONS_FILE`，指向管理员控制的绝对路径 JSON 文件。入口按仓库 URL 匹配。下面的路径与身份均是占位符。

```json
[
  {
    "kind": "commit",
    "entry": "commit-task",
    "repository": "https://github.com/example/project.git",
    "checkout": "/srv/project-development",
    "name": "Lumio project operations",
    "email": "lumio@example.invalid"
  }
]
```

只给常规开发 Runtime 登记 `commit`。该 Runtime 创建的自动 worktree 和已登记仓库必须匹配，
提交由普通写权限的 Codex 轮次发起。部署和独立检查用管理员配对的专用 Runtime，
运行账号与开发 Agent 隔离，登记这些入口时不可登记 `commit`。验证账号仅使用用于本步骤的仓库镜像，
没有部署、签名、工作代理或真实业务数据权限。如果要检查未合入主线的提交，镜像必须能从注册任务分支读取它。

```json
[
  {
    "kind": "check",
    "entry": "full-check",
    "repository": "https://github.com/example/project.git",
    "checkout": "/srv/project-verification",
    "bun": "/usr/local/bin/bun"
  }
]
```

专用部署 Runtime 的 `deploy` 入口具有字段 `entry`、`repository`、`checkout`、`target`、
`command`、`health` 和 `version_files`。首批 `target` 为 `mio`。`command` 是专用账号下
的受信可执行文件，只接收批准的完整提交。配置文件、命令及参与部署的文件使用管理员维护、开发 Agent
无法写入的绝对路径。把部署入口依赖的脚本加入 `version_files`，运行器会核对其内容哈希。
受信入口负责隔离构建状态和部署凭据，再调用仓库标准脚本 `bun run scripts/deploy-local.ts --mio --expected-main=<commit>`。
`health` 是部署目标的 HTTPS 健康接口，用于复核实际运行版本。Runtime 重新登记后的新入口版本需要由所有者在项目设置中保存。

### 手动登记的独立交付账号（既有部署，ADR 0091）

在开发 Runtime 同一台机器上配对独立的交付 Runtime。由管理员给该账号只读访问开发仓库与任务分支 Git 元数据，
使用独立的 Runtime 状态目录。给交付进程的 `LUMIO_PROJECT_OPERATIONS_FILE` 登记一个 `publish` 入口：

```json
[
  {
    "kind": "publish",
    "entry": "github-delivery",
    "repository": "https://github.com/example/project.git",
    "checkout": "/srv/project-development",
    "main": "main",
    "name": "Lumio delivery",
    "email": "lumio-delivery@example.invalid"
  }
]
```

用 `LUMIO_PROJECT_GITHUB_TOKEN` 注入仅限该仓库的 GitHub 身份，允许写 Contents 和 Pull requests，
并受仓库分支规则约束。在独立检查账号配置 `LUMIO_PROJECT_GITHUB_READ_TOKEN` 使用只读 Contents 读取已发布的提交，
或在检查账号的只读镜像同步 `refs/heads/lumio/pr/*` 至 `refs/remotes/origin/lumio/pr/*`。
检查在隔离目录运行，验证提交前使用的 Git 凭据不进入项目测试。开发、检查、交付及部署 Runtime 不共用敏感凭据。

从「项目操作」选择交付入口后，项目的自动 worktree 会执行 Git 写入限制。允许自动合并时须选定检查入口。
对有交接计划的任务，配置计划允许合并的阶段 ID，并将应经过的 review 列为它的前驱。
合并使用 GitHub 的直接 squash 合并，仓库要求人工 review 或其他合并规则时由 GitHub 裁决。
需要合并队列的仓库可保持自动合并关闭，通过 GitHub 完成合并，下一次交付会验证已合并的 PR 后复用记录。

### 网页开通受管交付（ADR 0092、0095）

在「设置 → GitHub」接入已有 App 或注册 App，再选择授权仓库。在各项目「远程仓库」选择相应仓库；所有项目复用同一次账户连接。需要受管交付时再检查设备并启用。一个在线 Runtime 负责本地开发与检查，Hub 负责 GitHub 操作。已配对设备需支持 `hub_git_delivery`；仓库 checkout 的 origin 必须与项目匹配。

#### 管理员部署参数

安装机为所有者生成仅其可读的 `~/.config/lumio/owner-browser.html`，在十分钟内打开，可为同一人的已登录浏览器启用管理权限。已授权浏览器可从「设置 → GitHub」签发十分钟有效的一次性链接。旧部署显式指定的浏览器在首次访问时迁入所有者会话。Hub 将通过网页接入的配置存于私有状态目录的 `instance-github-app.json`，文件仅服务账号可读写。域名来自 `LUMIO_PUBLIC_URL`，需要 HTTPS。已有配置优先。

兼容部署可继续用 GitHub App 的 `LUMIO_GITHUB_APP_CLIENT_ID`、
`LUMIO_GITHUB_APP_CLIENT_SECRET`、`LUMIO_GITHUB_APP_SLUG` 和
`LUMIO_GITHUB_APP_KEY_FILE`。私钥使用 Hub 可读的绝对路径，仅文件所有者有权访问。
GitHub App 回调地址为 Hub 公网 HTTPS 地址的根路径（含末尾的 `/`），
仓库权限需要 Contents 和 Pull requests 的读写权限。配置通过实例的服务密钥管理提供。
也可用 `LUMIO_GITHUB_APP_CONFIG_FILE` 指定私有 JSON 文件。文件由服务账号或 root 持有，
权限为 0600，部署方原子写入；Hub 在下次请求时加载，原有环境变量方式继续可用。

部署方可运行 `scripts/prepare-github-app.ts`，在同一台机器打开一次性的本机准备页。
通过 `--owner` 指定将持有私有 App 的 GitHub 账户，`--hub` 指定公开 HTTPS Hub 地址。
Mio 使用 `--mio --recovery-file <私有路径>`，部署配置须先将 Hub 的 `LUMIO_GITHUB_APP_CONFIG_FILE` 指向
`/etc/lumio-mio-trial/github-app.json`。准备页只在运行中的 Hub 已使用该配置路径、
公开地址匹配且尚无配置文件时开放。其他部署可用 `--output` 和 `--key-path` 生成
私有的 `github-app.env` 和 PEM 文件。所有者在 GitHub 页面亲自填写名称并创建 App。
回调核对账户、权限和单次状态后保存部署凭据。如果 SSH 接入失败，部署方可在原机器用
`--resume` 重试同一份私有凭据。随后所有者回到「设置 → GitHub」，在 GitHub 选择授权仓库，再在各项目中选仓。

管理员将签名的 macOS 交付组件发布到可信 HTTPS 地址后，可用
`LUMIO_DELIVERY_MAC_INSTALLER_URL` 将下载入口显示在开通向导中。
使用旧版设备协议时，向导会发现和核对已登记的执行器。旧版首次准备独立系统账号、登记入口
及提供签名安装包仍由部署维护方完成。交付与检查分别用独立 Unix 账号和
无通用 Agent 引擎的 Runtime，名称为开发设备名加 `-delivery` 和 `-check`。两种入口使用同一个登记仓库 URL，
并设置 `github_app: true`。已有使用私有环境令牌登记的入口仍可手动配置。

解除一个项目的仓库绑定只影响该项目。在设置中断开 GitHub 会列出受影响的项目，确认后停止相应项目的新交付。
