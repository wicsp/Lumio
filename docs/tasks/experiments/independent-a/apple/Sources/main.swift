import AppKit
import Foundation
import Markdown
import PDFKit

let show = CommandLine.arguments.contains("--show")
let app = NSApplication.shared
_ = app.setActivationPolicy(show ? .regular : .prohibited)
app.appearance = NSAppearance(named: .aqua)
app.finishLaunching()
let source = try String(contentsOf: url("fixtures/memo.md"), encoding: .utf8)
let panel = Board(source, history: transcript())
let window = NSWindow(
  contentRect: panel.bounds,
  styleMask: show ? [.titled, .closable, .miniaturizable] : [.borderless], backing: .buffered,
  defer: false)
window.isReleasedWhenClosed = false
window.title = "Lumio · 本机合成试验"
window.contentView = panel
func settle(_ view: NSView = panel) {
  view.layoutSubtreeIfNeeded()
  RunLoop.current.run(until: Date().addingTimeInterval(0.06))
  view.layoutSubtreeIfNeeded()
}
func snapshot(_ view: NSView, _ name: String) throws {
  settle(view)
  let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
  view.cacheDisplay(in: view.bounds, to: rep)
  try rep.representation(using: .png, properties: [:])!.write(to: url("out/" + name + "-raw.png"))
  if let pdf = panel.active.pdf { drawVisiblePDF(pdf, onto: rep, in: view) }
  try rep.representation(using: .png, properties: [:])!.write(to: url("out/" + name + ".png"))
}
if show {
  window.center()
  window.makeKeyAndOrderFront(nil)
  NSApp.activate(ignoringOtherApps: true)
  _ = NotificationCenter.default.addObserver(
    forName: NSWindow.willCloseNotification, object: window, queue: nil
  ) { _ in NSApp.terminate(nil) }
  var n = 0
  Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { timer in
    let chunks = ["\n还可以", "考虑一个", "独立条件，", "给不同的", "参与者", "相同的", "提示词。", "\n"]
    panel.chat.append(line(chunks[n % chunks.count], 15))
    n += 1
    if n >= 80 { timer.invalidate() }
  }
  app.run()
}
settle()
try snapshot(panel, "board")
var checks = [String: Bool]()
var metrics = [String: Any]()
func check(_ name: String, _ value: Bool) {
  checks[name] = value
  print(value ? "PASS" : "FAIL", name)
}
func close(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) < 1.0 }
func event(_ x: Int32, _ y: Int32) -> NSEvent {
  let wheel = CGEvent(
    scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -y, wheel2: -x, wheel3: 0)!
  return NSEvent(cgEvent: wheel)!
}
func sample(_ name: String, _ n: Int, _ work: (Int) -> Void) {
  var times = [Double]()
  for i in 0..<n {
    let start = DispatchTime.now().uptimeNanoseconds
    work(i)
    times.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
  }
  times.sort()
  metrics[name] = [
    "n": n, "ms_p50": times[(n - 1) / 2], "ms_p95": times[Int(ceil(0.95 * Double(n))) - 1],
    "ms_max": times.last!,
  ]
}
let paper = panel.active.primary
let strip = panel.active
let chat = panel.chat
metrics["initial"] = [
  "paperHeight": paper.bottom, "chatHeight": chat.bottom, "chatOffset": chat.offset,
  "dx": event(40, 1).scrollingDeltaX, "dy": event(1, 40).scrollingDeltaY,
]
paper.scrollWheel(with: event(0, 118))
let firstY = paper.offset
check("body scroll stays on desk", firstY > 0 && panel.desk == 0 && strip.offset == 0)
paper.scrollWheel(with: event(220, 5))
let firstX = strip.offset
check("horizontal preserves reading Y", firstX > 0 && close(firstY, paper.offset))
panel.header.scrollWheel(with: event(0, 26))
check("small wheel ignored", panel.desk == 0)
panel.header.scrollWheel(with: event(0, 72))
check(
  "rail switches to another desk",
  panel.desk == 1 && panel.active.offset == 0 && panel.active.primary.offset == 0)
panel.active.primary.scrollWheel(with: event(52, 0))
panel.active.primary.scrollWheel(with: event(0, 64))
let secondX = panel.active.offset
let secondY = panel.active.primary.offset
panel.header.scrollWheel(with: event(0, -98))
check(
  "return restores x and y",
  panel.desk == 0 && close(firstX, panel.active.offset)
    && close(firstY, panel.active.primary.offset))
func wheelAt(_ child: NSView, _ x: Int32, _ y: Int32) {
  let pt = child.convert(NSPoint(x: 20, y: 22), to: panel.superview)
  panel.hitTest(pt)?.scrollWheel(with: event(x, y))
}
paper.move(0)
strip.move(0)
wheelAt(paper, 0, 58)
check("wheel reaches paper via hit test", close(paper.offset, 58))
wheelAt(paper, 29, 1)
check("horizontal via hit test", close(strip.offset, 29))
wheelAt(panel.header, 0, 94)
check("rail via hit test", panel.desk == 1)
panel.select(0)
paper.move(firstY)
strip.move(firstX)
let phrase = "需要保留实验条件，避免混淆。　"
let initialBottom = chat.bottom
for _ in 0..<8 { chat.append(line(phrase, 15)) }
check("chat first follows", chat.following && chat.bottom > initialBottom)
chat.scrollWheel(with: event(0, -124))
let held = chat.offset
for _ in 0..<8 { chat.append(line(phrase, 15)) }
check("manual hold", !chat.following && close(held, chat.offset))
panel.header.scrollWheel(with: event(0, 92))
check(
  "global reading unaffected by switch",
  close(held, panel.chat.offset) && close(secondY, panel.active.primary.offset)
    && close(secondX, panel.active.offset))
chat.scrollWheel(with: event(0, 4096))
let before = chat.bottom
for _ in 0..<8 { chat.append(line(phrase, 15)) }
check("return to bottom resumes", chat.following && chat.bottom > before)
let encoder = JSONEncoder()
let poseURL = url("out/position.json")
try encoder.encode(panel.pose).write(to: poseURL, options: .atomic)
let pose = try JSONDecoder().decode(Pose.self, from: Data(contentsOf: poseURL))
let copied = Rich(attributedString: chat.bodyText.attributedString())
let reloaded = Board(source, history: copied, restore: pose)
let saved = reloaded.pose
check(
  "fresh view restores both desks and chat",
  saved.desk == 1 && close(saved.x[0], firstX) && close(saved.y[0], firstY)
    && close(saved.x[1], secondX) && close(saved.y[1], secondY) && close(saved.chat, chat.offset))
metrics["positions"] = [
  "x0": firstX, "y0": firstY, "x1": secondX, "y1": secondY, "held": held, "end": chat.offset,
]
panel.select(0)
sample("horizontalHandler", 240) { i in paper.scrollWheel(with: event(i % 2 == 0 ? -16 : 16, 1)) }
sample("deskHandler", 80) { i in panel.header.scrollWheel(with: event(0, i % 2 == 0 ? 94 : -94)) }
sample("streamLayout", 200) { i in chat.append(line(i % 4 == 0 ? "\n语料" : "追加", 15)) }
check("stress still follows", chat.following && panel.desk == 0 && close(firstX, strip.offset))
sample("offscreenCapture", 20) { _ in
  autoreleasepool {
    let rep = panel.bitmapImageRepForCachingDisplay(in: panel.bounds)!
    panel.cacheDisplay(in: panel.bounds, to: rep)
  }
}
let raw = render(source, patchWiki: false)
let native = render(source)
func links(_ text: Rich) -> [String] {
  var result = [String]()
  text.enumerateAttribute(.link, in: NSRange(location: 0, length: text.length)) { attr, _, _ in
    if let attr { result.append(String(describing: attr)) }
  }
  return result
}
check("SwiftMath attachments", native.string.filter { $0 == "\u{fffc}" }.count == 3)
let rawLinks = links(raw)
let adapted = links(native)
metrics["rawLinks"] = rawLinks
metrics["adaptedLinks"] = adapted
check("native Chinese", raw.string.contains("第二轮"))
check(
  "native Markdown targets",
  rawLinks.contains("https://example.org/")
    && rawLinks.contains("lumio:pap_01J00000000000000000000000"))
check("wiki literal before adaptation", raw.string.contains("[[间隔练习|间隔练习的记录]]"))
check(
  "wiki resolved with adapter", adapted.contains("fixture:间隔练习") && !native.string.contains("[["))
try raw.string.write(to: url("out/native-raw.txt"), atomically: true, encoding: .utf8)
try native.string.write(to: url("out/native.txt"), atomically: true, encoding: .utf8)
let debug = Document(parsing: source).debugDescription()
try debug.write(to: url("out/ast.txt"), atomically: true, encoding: .utf8)
check("equation remains literal", raw.string.contains(#"\frac{S_7}{S_0}"#))
if let index = adapted.firstIndex(of: "fixture:间隔练习") {
  _ = paper.textView(paper.bodyText, clickedOnLink: adapted[index], at: 0)
  check("wiki focuses local page", close(strip.offset, 536))
}
let editor = NSTextView(usingTextLayoutManager: true)
editor.isRichText = false
editor.isAutomaticQuoteSubstitutionEnabled = false
editor.isAutomaticDashSubstitutionEnabled = false
editor.string = source
let composition = NSTextView(usingTextLayoutManager: true)
composition.isRichText = false
composition.string = "下一步"
let targetRange = NSRange(location: 3, length: 0)
composition.setMarkedText(
  "fu cha", selectedRange: NSRange(location: 6, length: 0), replacementRange: targetRange)
let marked = composition.hasMarkedText()
composition.insertText("复查", replacementRange: composition.markedRange())
composition.unmarkText()
check(
  "TextKit 2 marked composition API",
  composition.textLayoutManager != nil && marked && composition.string == "下一步复查"
    && !composition.hasMarkedText())
let marker = "\n\n复查差异，保留原始样本。🌱\n"
editor.insertText(
  marker, replacementRange: NSRange(location: (source as NSString).length, length: 0))
try Data(editor.string.utf8).write(to: url("out/roundtrip.md"), options: .atomic)
let reread = try String(contentsOf: url("out/roundtrip.md"), encoding: .utf8)
check(
  "UTF-8 exact save and rendered update",
  Data(reread.utf8) == Data((source + marker).utf8) && render(reread).string.contains("🌱"))
sample("markdownRender", 100) { _ in _ = render(source) }
let pdf = strip.pdf!
let doc = pdf.document!
let texts = (0..<doc.pageCount).map { doc.page(at: $0)?.string ?? "" }
try texts.joined(separator: "\n---\n").write(
  to: url("out/pdf.txt"), atomically: true, encoding: .utf8)
check(
  "PDF Chinese and page count",
  doc.pageCount == 3 && texts[0].contains("间隔练习") && texts[1].contains("第二页观察")
    && texts[2].contains("第三页回读"))
check(
  "PDF continuous", pdf.displayMode == .singlePageContinuous && pdf.displayDirection == .vertical)
func pdfPage() -> Int {
  guard let p = pdf.currentPage else { return -1 }
  return doc.index(for: p)
}
settle()
let initial = pdfPage()
pdf.go(to: doc.page(at: 1)!)
settle()
let target = pdfPage()
panel.select(1)
panel.select(0)
settle()
check("PDF page retained switching desks", pdfPage() == 1)
try snapshot(panel, "page2")
pdf.go(to: doc.page(at: 0)!)
settle()
let returned = pdfPage()
metrics["pdfPages"] = [initial, target, returned]
check("PDF go to page two and back", initial == 0 && target == 1 && returned == 0)
let many = Rich(string: "")
for _ in 0..<30 { many.append(transcript()) }
let longChat = Sheet(chat.frame, many)
longChat.move(longChat.bottom)
metrics["longChatUTF16"] = many.length
sample("longStreamLayout", 150) { _ in longChat.append(line("补充", 15)) }
check("long stream follows", longChat.following)
metrics["checks"] = checks
let result = try JSONSerialization.data(
  withJSONObject: metrics, options: [.prettyPrinted, .sortedKeys])
try result.write(to: url("out/result.json"))
print(checks.filter { $0.value }.count, "/", checks.count)
if checks.values.contains(false) { exit(1) }
