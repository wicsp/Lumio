import AppKit
import PDFKit
import SwiftUI

struct Top: View {
  let name: String
  let index: Int
  var body: some View {
    HStack(spacing: 15) {
      Image(systemName: "sun.horizon.fill").font(.system(size: 23)).foregroundStyle(
        Color(nsColor: moss))
      Text("Lumio").font(.system(size: 24, weight: .bold, design: .rounded))
      Divider().frame(height: 21).padding(.horizontal, 7)
      Image(systemName: "rectangle.stack").foregroundStyle(Color(nsColor: stone))
      Text(name).font(.system(size: 15, weight: .semibold))
      Text("0\(index+1) / 02").monospacedDigit().font(.system(size: 12))
        .foregroundStyle(Color(nsColor: stone))
      Spacer()
      Label("上下切换书桌", systemImage: "arrow.up.arrow.down").font(.system(size: 12))
        .foregroundStyle(Color(nsColor: stone))
      Spacer().frame(width: 40)
    }.foregroundStyle(Color(nsColor: ink)).padding(.horizontal, 24).frame(
      maxWidth: .infinity, maxHeight: .infinity)
  }
}
class Rail: Surface {
  var wheel: ((CGFloat) -> Void)?
  override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
  override func scrollWheel(with e: NSEvent) {
    if abs(e.scrollingDeltaY) > abs(e.scrollingDeltaX), e.momentumPhase.isEmpty {
      wheel?(-e.scrollingDeltaY)
    }
  }
}
class Strip: NSScrollView {
  let row = Surface(frame: NSRect(x: 0, y: 0, width: 1572, height: 730))
  let primary: Sheet
  let pdf: PDFView?
  var offset: CGFloat { contentView.bounds.minX }
  init(_ index: Int, _ frame: NSRect, _ source: String) {
    let note = Surface(frame: NSRect(x: 0, y: 0, width: 520, height: 730))
    primary = Sheet(NSRect(x: 36, y: 62, width: 448, height: 646), render(source))
    pdf = index == 0 ? PDFView(frame: NSRect(x: 12, y: 52, width: 430, height: 665)) : nil
    super.init(frame: frame)
    drawsBackground = false
    hasHorizontalScroller = false
    documentView = row
    note.fill(.white, 14)
    note.label("笔记     /     0\(index+1)", 36, 23, 200, 12, stone)
    note.addSubview(primary)
    row.addSubview(note)
    let report = Surface(frame: NSRect(x: 536, y: 0, width: 454, height: 730))
    report.fill(.white, 14)
    if let pdf {
      report.label("文稿     /     Typst", 26, 18, 220)
      pdf.displayMode = .singlePageContinuous
      pdf.displayDirection = .vertical
      pdf.backgroundColor = .white
      pdf.displaysPageBreaks = true
      pdf.document = PDFDocument(url: url("out/report.pdf"))
      pdf.autoScales = true
      report.addSubview(pdf)
    } else {
      report.label("摘录     /     02", 26, 18, 200)
      let right = Sheet(
        NSRect(x: 26, y: 55, width: 400, height: 645), render("# 复述的边界\n\n记录遗漏的细节，也记录复述时新出现的解释。"))
      right.onHorizontal = { [weak self] dx in self?.moveBy(dx) }
      report.addSubview(right)
    }
    row.addSubview(report)
    let extra = Surface(frame: NSRect(x: 1006, y: 0, width: 566, height: 730))
    extra.fill(warm, 14)
    extra.label("观察     /     03", 36, 23, 200)
    let other = Sheet(
      NSRect(x: 36, y: 62, width: 488, height: 645), render("# 下一次观察\n\n把错误分类，分开记录遗漏、次序错置与新引入的推论。"))
    extra.addSubview(other)
    row.addSubview(extra)
    other.onHorizontal = { [weak self] dx in self?.moveBy(dx) }
    primary.onHorizontal = { [weak self] dx in self?.moveBy(dx) }
    primary.onLink = { [weak self] target in
      if target == "fixture:间隔练习" { self?.move(536) }
    }
  }
  required init?(coder: NSCoder) { fatalError() }
  func move(_ x: CGFloat) {
    contentView.scroll(to: NSPoint(x: min(row.frame.width - contentSize.width, max(0, x)), y: 0))
    reflectScrolledClipView(contentView)
  }
  func moveBy(_ x: CGFloat) { move(offset + x) }
  override func scrollWheel(with e: NSEvent) {
    if abs(e.scrollingDeltaX) > abs(e.scrollingDeltaY) { moveBy(-e.scrollingDeltaX) }
  }
}
struct Pose: Codable {
  let desk: Int
  let x, y: [CGFloat]
  let chat: CGFloat
}
class Board: Surface {
  let header = Rail(frame: NSRect(x: 0, y: 0, width: 1026, height: 74))
  let chat: Sheet
  let discussion = Surface(frame: NSRect(x: 1026, y: 0, width: 334, height: 844))
  let desks: [Strip]
  var desk = 0
  var travel: CGFloat = 0
  var last: TimeInterval = 0
  var active: Strip { desks[desk] }
  var pose: Pose {
    Pose(
      desk: desk, x: desks.map { $0.offset }, y: desks.map { $0.primary.offset }, chat: chat.offset)
  }

  init(_ source: String, history: Rich, restore: Pose? = nil) {
    let frame = NSRect(x: 18, y: 74, width: 990, height: 730)
    desks = [
      Strip(0, frame, source),
      Strip(1, frame, source.replacingOccurrences(of: "记忆在何时变得清晰", with: "如何组织一次访谈")),
    ]
    chat = Sheet(NSRect(x: 24, y: 88, width: 286, height: 625), history)
    super.init(frame: NSRect(x: 0, y: 0, width: 1360, height: 844))
    fill(canvas)
    addSubview(header)
    header.wheel = { [weak self] dy in
      guard let self else { return }
      let now = ProcessInfo.processInfo.systemUptime
      if now - last > 0.24 || travel * dy < 0 { travel = 0 }
      last = now
      travel += dy
      if abs(travel) >= 60 {
        self.select(travel > 0 ? 1 : 0)
        travel = 0
      }
    }
    for s in desks { addSubview(s) }
    label("左右浏览纸页", 24, 812, 200, 12, stone)
    label("合成样本   ·   仅本机", 865, 812, 152, 12, stone)
    addSubview(discussion)
    discussion.fill(warm)
    discussion.label("讨论", 24, 24, 140, 18, ink)
    discussion.label("跨书桌", 256, 24, 72, 12, moss)
    discussion.addSubview(chat)
    let box = Surface(frame: NSRect(x: 18, y: 737, width: 298, height: 84))
    box.fill(canvas, 14)
    box.label("写下你的想法…", 16, 10, 240, 15, stone)
    box.label("仅演示布局", 16, 50, 140, 12, stone)
    discussion.addSubview(box)
    select(restore?.desk ?? 0)
    for (i, s) in desks.enumerated() {
      s.move(restore?.x[i] ?? 0)
      s.primary.move(restore?.y[i] ?? 0)
    }
    chat.move(restore?.chat ?? chat.bottom)
  }
  required init?(coder: NSCoder) { fatalError() }
  func select(_ target: Int) {
    desk = target
    for (i, s) in desks.enumerated() { s.isHidden = i != target }
    header.subviews.forEach { $0.removeFromSuperview() }
    let title = NSHostingView(rootView: Top(name: desk == 0 ? "阅读与记忆" : "访谈设计", index: desk))
    title.frame = header.bounds
    header.addSubview(title)
  }
}
func transcript() -> Rich {
  let history = Rich(string: "")
  for (u, a) in [
    ("怎么读这份练习记录？", "先比较同一行的两个时间点，再看两组的差异。"),
    ("阅读组起点更高，会干扰判断吗？", "会。先算两组保持率，同时保留原分数，这样容易看出起点的影响。"),
    ("第七天的差异说明了什么？", "在这个虚构样本里，主动提取组的表现更好。但两个均值还不足以回答原因。"),
    ("下一轮该补哪些数据？", "先补每个参与者的原始得分，再记录有没有提示词。这个信息能帮我们分辨回忆和识别。"),
    ("如果只能问一个问题呢？", "我会问，换一篇没见过的短文，读者还能不能用同样的方法讲清楚其中的关系？"),
  ] {
    history.append(line("你\n", 13, rose, .semibold))
    history.append(line(u + "\n\n", 15, ink, .medium))
    history.append(line("Lumio\n", 13, moss, .semibold))
    history.append(line(a + "\n\n", 15))
  }
  return history
}
