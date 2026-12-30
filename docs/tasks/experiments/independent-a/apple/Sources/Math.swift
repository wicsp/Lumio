import AppKit
import SwiftMath

// Fixture-only postprocessor. The authoritative Markdown string is never overwritten.
func replaceMath(_ text: Rich) {
  let regex = try! NSRegularExpression(pattern: #"\$\$([^$]+)\$\$|\$([^$\n]+)\$"#)
  for match in regex.matches(in: text.string, range: NSRange(location: 0, length: text.length))
    .reversed()
  {
    let display = match.range(at: 1).location != NSNotFound
    let tex = (text.string as NSString).substring(with: match.range(at: display ? 1 : 2))
      .trimmingCharacters(in: .whitespacesAndNewlines)
    var renderer = MathImage(
      latex: tex, fontSize: display ? 22 : 16, textColor: display ? moss : ink,
      labelMode: display ? .display : .text)
    let (error, image, layout) = renderer.asImage()
    guard error == nil, let image, let layout else { continue }
    let attachment = NSTextAttachment()
    attachment.image = image
    attachment.bounds = NSRect(
      x: 0, y: display ? 0 : -layout.descent, width: image.size.width, height: image.size.height)
    let cell = Rich(attachment: attachment)
    let para = NSMutableParagraphStyle()
    para.lineSpacing = 8
    if display { para.alignment = .center }
    cell.addAttribute(
      .paragraphStyle, value: para, range: NSRange(location: 0, length: cell.length))
    text.replaceCharacters(in: match.range, with: cell)
  }
}
