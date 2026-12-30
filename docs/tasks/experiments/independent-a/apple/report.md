# A5 / A6 · 在 Mac 上保留 Lumio 的阅读方式

2026-12-30，Lumio 基线 `acb414ac`，macOS 27.0.1 arm64，Apple Swift 6.4，Bun 1.4.4，Typst 0.15.1。仅合成材料。本机临时 Swift 包，未安装应用或访问个人数据。所有模型输出用固定字符串回放。

**建议推进 Mac 原生书桌原型，保留 Web 阅读和编辑入口。** 书桌和纸页负责阅读位置，跨桌讨论只有一个滚动容器。PDF 直接放在纸页内连续阅读。Markdown 仍以原始文本为准，双链解析、地址校验和公式降级必须有与当前 Web 共享的用例。

## A5 · 阅读动作

运行实际 SwiftUI 标题、AppKit 装载的两张书桌、横向纸页和一列讨论。用进程内 CGEvent 生成像素滚轮，转成 NSEvent 后分别调用滚动处理和命中测试，不向系统发事件。

- 笔记内纵向滚动，只移动正文。横向滚动移动整排。标题带纵移累计 60 点切桌，忽略惯性阶段。固定宽高，切桌复用已装载视图。
- 两桌纸页位置分别为 (220, 118) 和 (52, 64) 点。切换后复原，位置写入 JSON 后用相同内容重建视图仍复原。这里只保存每桌横向位置、主笔记纵向位置、当前桌和讨论位置。PDF 页码在同一进程换桌时保留。
- 讨论末尾距离小于 2 点时跟随。向上读 124 点、继续追加、换桌时仍停在第 359 点。回底继续追加后自动跟到第 821 点。

本轮 28 项原生断言全过。以下是单次 release 构建离屏数据，单位为毫秒。原始明细见 `evidence/result.json`。

| 本机操作 | 次数 | p50 | p95 |
|---|---:|---:|---:|
| 合成横向事件与处理 | 240 | 0.009 | 0.012 |
| 合成切桌事件与更新标题 | 80 | 0.386 | 1.130 |
| 每次追加短文本并排版 | 200 | 0.096 | 0.194 |
| 初始 8,310 个 UTF-16 单元的讨论追加 | 150 | 0.101 | 0.165 |
| 样例 Markdown 转属性文本，含公式 | 100 | 0.476 | 0.664 |
| 整个离屏视图复制到位图 | 20 | 48.034 | 61.755 |

这些处理时间不能推算帧率。没有计时真实触控板、屏幕合成、网络或掉帧。整屏复制开销较高，不建议用它实现切桌动画。需要实机再测斜划锁轴、惯性、正文与 PDF 区域边界、窗口缩放、长文改写后锚点恢复。未测 iPhone 和 iPad。

## A6 · 同一份研究记录

| 样例 | Lumio 现有 Web | Mac 本机 |
|---|---|---|
| 中文与链接 | 调用仓库 renderMarkdown，输出外链、data-note、data-resource | Swift Markdown 保留中文、HTTPS 和 lumio:pap_… 目标。双链是普通文本，需额外转换。样例只处理带别名的双链，测了本地页定位，未访问真实目标 |
| 数学 | KaTeX 加载前保留 3 个占位，加载后输出 3 段 MathML | Swift Markdown 输出字面量。SwiftMath 补上两处行内下标和一个独立分式，作为 NSTextAttachment。未覆盖复杂宏、无障碍朗读或公式复制 |
| 编辑 | 用仓库安装的 CodeMirror EditorState 追加一行中文和表情 | TextKit 2 的 NSTextView 编辑源码、原子写盘、回读重渲染。两端 cmp 逐字节相同。还测了程序调用 setMarkedText 和提交候选文本，未启动真实输入法 |
| Typst | 未做浏览器 PDF 对照 | CLI 编译含中文、表格和公式的三页样例，PDFKit 连续纵向显示，逐页提取中文、第一页跳第二页、换桌回来、返回第一页通过 |

Web 只测 HTML 输出和编辑器状态，没有浏览器 UI 性能数据。原生阅读态采用传统 NSTextView 排版，编辑测试使用 TextKit 2。小样本中的双链和数学转换均为展示用途，不足以替代完整语法、安全校验或版本冲突处理。不得把属性文本反向覆盖源文件。

## 复跑

将本目录的 `Sources/`、`fixtures/`、`Package.swift`、`Package.resolved`、`baseline.ts`、`build.sh` 和 `run.sh` 拷贝到可写临时目录，在该目录执行。需已安装依赖的 Lumio 检出、可用的 Xcode、Typst 和 Bun。首次需要访问 SwiftPM 上游。

```bash
export LUMIO_ROOT=/absolute/path/to/lumio
export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer
bash run.sh
# 可选，打开独立演示窗口，标题带上下滑，正文左右滑，右侧讨论回放约 24 秒
bash run.sh --show
```

`out/result.json`、`out/web.json`、`out/ast.txt`、`out/web.html`、`out/position.json`、`out/report.pdf` 和 `out/roundtrip.md` 是复跑证据。演示输入框只展示布局，编辑测试为独立控件。离屏截图 `out/board-raw.png` 不含 PDFKit 的瓦片层，`out/board.png` 用 PDFPage 按 PDFView 返回的可见坐标补绘，仅供展示。PDF 断言直接查询 PDFKit。

临时包固定了 swift-markdown 0.9.0、间接 swift-cmark 0.9.0 和 SwiftMath 1.8.1，解析提交见 Package.resolved。未向 Lumio 添加依赖。可选替代方案为原生界面内局部复用 KaTeX。引入生产前还要核对 SwiftMath 字体的独立授权及发布声明。
