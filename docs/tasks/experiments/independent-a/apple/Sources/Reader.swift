import AppKit
import Markdown
import PDFKit

let ink = NSColor(srgbRed: 0.12, green: 0.18, blue: 0.19, alpha: 1)
let moss = NSColor(srgbRed: 0.04, green: 0.42, blue: 0.36, alpha: 1)
let stone = NSColor(srgbRed: 0.39, green: 0.44, blue: 0.44, alpha: 1)
let canvas = NSColor(srgbRed: 0.934, green: 0.939, blue: 0.926, alpha: 1)
let warm = NSColor(srgbRed: 0.993, green: 0.990, blue: 0.972, alpha: 1)
let rose = NSColor(srgbRed: 0.7, green: 0.32, blue: 0.16, alpha: 1)
let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
func url(_ path: String) -> URL { root.appendingPathComponent(path) }
typealias Rich = NSMutableAttributedString
func line(
  _ text: String, _ size: CGFloat = 16, _ color: NSColor = ink, _ weight: NSFont.Weight = .regular,
  _ spacing: CGFloat = 8
) -> Rich {
  let style = NSMutableParagraphStyle()
  style.lineSpacing = spacing
  return Rich(
    string: text,
    attributes: [
      .font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color,
      .paragraphStyle: style,
    ])
}
func render(_ source: String, patchWiki: Bool = true) -> Rich {
  let doc = Document(parsing: source)
  let result = Rich(string: "")
  func inline(_ node: Markup, _ size: CGFloat, _ color: NSColor, _ weight: NSFont.Weight) {
    if let text = node as? Markdown.Text {
      result.append(line(text.string, size, color, weight))
      return
    }
    if node is SoftBreak || node is LineBreak {
      result.append(line("\n"))
      return
    }
    let mark = result.length
    for child in node.children { inline(child, size, color, node is Strong ? .bold : weight) }
    if let link = node as? Markdown.Link, let raw = link.destination,
      let u = URL(string: raw), ["https", "lumio"].contains(u.scheme)
    {
      result.addAttributes(
        [.link: u, .foregroundColor: moss],
        range: NSRange(location: mark, length: result.length - mark))
    }
  }
  for block in doc.children {
    if let item = block as? Heading {
      let h1 = item.level == 1
      inline(block, h1 ? 29 : 18, h1 ? ink : moss, .semibold)
    } else {
      inline(block, 16, ink, .regular)
    }
    result.append(line("\n\n", 11))
  }
  // Fixture-only adaptation. Never give synthetic resource URLs to the OS.
  if patchWiki {
    let regex = try! NSRegularExpression(pattern: #"\[\[([^\]|]+)\|([^\]]+)\]\]"#)
    for match in regex.matches(
      in: result.string, range: NSRange(location: 0, length: result.length)
    ).reversed() {
      let text = result.string as NSString
      let caption = line(text.substring(with: match.range(at: 2)), 16, moss, .medium)
      caption.addAttribute(
        .link, value: "fixture:" + text.substring(with: match.range(at: 1)),
        range: NSRange(location: 0, length: caption.length))
      result.replaceCharacters(in: match.range, with: caption)
    }
  }
  if patchWiki { replaceMath(result) }
  return result
}

class Surface: NSView {
  override var isFlipped: Bool { true }
  func fill(_ color: NSColor, _ radius: CGFloat = 0) {
    wantsLayer = true
    layer?.backgroundColor = color.cgColor
    layer?.cornerRadius = radius
    layer?.masksToBounds = true
  }
  func label(
    _ text: String, _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ size: CGFloat = 12,
    _ color: NSColor = stone
  ) {
    let item = NSTextField(labelWithString: text)
    item.font = .systemFont(ofSize: size, weight: .semibold)
    item.textColor = color
    item.frame = NSRect(x: x, y: y, width: w, height: 22)
    addSubview(item)
  }
}
class Sheet: NSScrollView, NSTextViewDelegate {
  let bodyText = NSTextView(usingTextLayoutManager: false)
  var onHorizontal: ((CGFloat) -> Void)?
  var selected: String?
  var onLink: ((String) -> Void)?
  var bottom: CGFloat { max(0, bodyText.frame.height - contentSize.height) }
  var offset: CGFloat { contentView.bounds.minY }
  var following: Bool { bottom - offset < 2 }
  init(_ frame: NSRect, _ content: Rich) {
    super.init(frame: frame)
    hasVerticalScroller = false
    drawsBackground = false
    let t = bodyText
    t.frame = NSRect(origin: .zero, size: contentSize)
    t.textContainer?.widthTracksTextView = true
    t.textContainer?.lineFragmentPadding = 0
    t.isHorizontallyResizable = false
    t.isVerticallyResizable = true
    t.isEditable = false
    t.drawsBackground = false
    t.delegate = self
    t.linkTextAttributes = [
      .foregroundColor: moss, .underlineStyle: NSUnderlineStyle.single.rawValue,
    ]
    documentView = t
    t.textStorage!.setAttributedString(content)
    reflow()
  }
  required init?(coder: NSCoder) { fatalError() }
  func reflow() {
    let t = bodyText
    let l = t.layoutManager!
    let c = t.textContainer!
    l.ensureLayout(for: c)
    t.setFrameSize(
      NSSize(
        width: contentSize.width,
        height: max(contentSize.height, ceil(l.usedRect(for: c).height) + 18)))
  }
  func move(_ value: CGFloat) {
    contentView.scroll(to: NSPoint(x: 0, y: max(0, min(bottom, value))))
    reflectScrolledClipView(contentView)
  }
  override func scrollWheel(with e: NSEvent) {
    if let steer = onHorizontal, abs(e.scrollingDeltaX) > abs(e.scrollingDeltaY) {
      steer(-e.scrollingDeltaX)
    } else {
      move(offset - e.scrollingDeltaY)
    }
  }
  func append(_ content: Rich) {
    let stick = following
    let before = offset
    bodyText.textStorage!.append(content)
    reflow()
    move(stick ? bottom : before)
  }
  func textView(_ textView: NSTextView, clickedOnLink link: Any, at index: Int) -> Bool {
    selected = String(describing: link)
    onLink?(selected!)
    return true
  }
}
