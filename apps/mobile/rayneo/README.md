# Lumio 镜片 0.1.0+1

发送端是现有 Lumio iPhone 主屏幕 PWA（apps/web）。本目录只构建接收端 com.wicsp.lumiolens。独立于 LumioVoice，不共用配对码、账号、语音桥、工程目录或包名。

## 使用条件

现有 HTTPS Hub 必须同时提供本分支的页面和接口。只导入 RPK 不会升级日常实例。公开源码使用占位主机 hub.example.com。构建个人接收端前，在本地将 manifest.json 的 networkHosts 与 src/main.ts 的 endpoint 同步指向自己的 HTTPS Hub，勿提交私有地址。接收端禁止重定向，保留证书校验。手机已有 Lumio 登录与雷鸟 AI 蓝牙连接。运行时不用 Mac、语音桥、固件改动或另一个网关。

1. 在 iPhone 雷鸟 AI 的 DevTool → 运行与调试导入 build/LumioLens.rpk，从 Park → 我的打开「Lumio 镜片」。首次应为空屏。
2. 在 Lumio 经典主对话、助手历史或纸桌「讨论」选择一条无敏感信息的长回答，点「投送到眼镜」。此时仅本机预览，可以试按戒指看「已识别按键」显示哪个动作。未识别时使用屏幕按钮。
3. 点「生成投送码」，复制，在两分钟内只粘贴一次到「Lumio 镜片」并连接。回 Lumio 核对接收端标识，与雷鸟 AI 显示的末六位一致才确认投送。标识无需输入。不一致就断开。勿转发投送码、截图或剪贴板内容。
4. 方向键或 PageUp / PageDown 翻页，Enter 确认，空格开始或停止显示，Esc 清屏。系统若向前台页面交付 MediaPlayPause 或 MediaStop 也可控制。点预览区使面板聚焦。开始和停止只控制显示，不录音、不提问。关闭面板后当前页保留到过期，再打开需要重新确认才发新页。
5. 结束时点「断开连接」撤销，接收端下次轮询清空。接收端「清屏并忘记连接」会立即清空本地票据。临时断网自动重试。退出进程、重启 Hub、重新载入 PWA 或超过 30 分钟后重新配对，每次只需一个新码。

## 范围与验收

- 页面只接收用户选择的助手正文，不从 DOM 抓取工具、提问、其他消息或登录凭据。普通新回答不会自动推送。每次最多四行，每行不超过 22 个 UTF-16 单元，按字素切分。超长单个字素拒绝投送。空行省略，Markdown 作为纯文字显示。显示中翻页才发送新页。
- 已登录用户用 /v2/lens/control 签发一次性码。/v2/lens/receive 兑换仅能接收当前页和确认序号的内存票据。控制端区分本地预览、待配对、接收端离线、等待回执和已应用。回执指 RAPP 更新了状态，不代表镜片实际发光。Hub 只保留最新一页，90 秒过期。停止、清屏、撤销后检查旧页不会重现。
- 前台验收用带首句和末句的四页回答。确认首屏、前后页、边界、清屏，核对雷鸟 AI 一直保持官方连接。切换到另一条回答后先核验没有自动发送。记录戒指品牌、型号、工作模式与各键被识别的动作，勿记录私密正文或凭据。
- 切换应用时 Lumio 暂停状态轮询，镜片场景隐藏时会清空并暂停。返回时若进程和票据还在，重新取最新有效页。雷鸟 AI 被挂起时可能需切回它，快速连翻只显示最后一页。断网后恢复应只出现未过期的最新页。单机切换是否可持续刷新须实测。
- 锁屏分别测试 10 秒和超过 90 秒。检查解锁后是否恢复、过期内容是否消失。系统挂起时计时器和网络都可能暂停，无法保证锁屏时立刻清屏，请先清屏并确认。无后台保活、媒体会话或音量键拦截。参见 [WebKit 后台限制](https://webkit.org/blog/8970/how-web-content-can-affect-power-usage/)。
- 无证据证明此戒指支持 HID、专有 BLE 或其他模式。键盘适配器可由 lens-input.ts 的 LensInput 替换。只响应面板内送达的按键，不做蓝牙发现或抢连。未验证雷鸟 AI 与其他 RAPP 同时前台运行。

## 参考与依赖

[OpenRayneo b78c6b8](https://github.com/Tobi1chi/OpenRayneo/tree/b78c6b8916fc647847ac0af6edd589db2c3d58ac) 的 RayneoGenUI 0.5.5+11，Apache-2.0。manifest.json 和 package.json 指定 @rayneo/rapp-pack 1.0.0，Node ^22.18.0 或 >=24.11.0。原网关还用 qrcode ^1.5.4、selfsigned ^5.5.0、ws ^8.23.2。参考 src/protocol.ts、src/main.ts、gateway/server.mjs。只实现文本 ui.mount 和对应 id、rev 的 ui.unmount，外层用 Hub HTTPS 和序号。未打包上游源码、素材或网关，不能直接与原 WSS 网关互换。Legacy 直连有释放蓝牙再切回官方应用的逻辑，未采用。

Lumio 主仓库没有新增运行依赖或数据库迁移。接收端单独声明构建用官方 SDK 1.0.0。开发版仅供本机导入验证。安装对应版本的 rapp CLI，并让本目录 node_modules/@rayneo/rapp-pack 指向同版本包，按下列步骤复测。

```sh
# 本目录
rapp check
rapp lint
rapp build --output build/LumioLens.rpk
rapp verify build/LumioLens.rpk --json
node tests/verify.mjs
```

```sh
# 仓库根目录，Bun 1.4.4
bun test apps/hub/test/lens.test.ts apps/web/test/browser/lens.test.ts
bun run schema:export
bun run check
```

可选端到端联测使用隔离的 playwright-core 1.66.1 和已安装的测试 WebKit 或 Mac Google Chrome。TEST_DEPS 为其独立 npm 项目目录，OPENRAYNEO 为上面锁定版本的检出目录。只创建临时回环 Hub 和合成会话，读取实际 RPK 的 main.js，以模拟宿主状态检查画面，调用上游 mount 校验文本卡片。测试不访问正式账号和眼镜。

```sh
for mode in classic desk; do
  for engine in webkit chromium; do
    bun scripts/verify-lens.mjs "$TEST_DEPS" "$OPENRAYNEO" "$mode" "$engine"
  done
done
```
