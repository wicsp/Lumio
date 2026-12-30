import AppKit
import PDFKit

// PDFKit tiled layers are absent from cacheDisplay when the window is off screen.
// Save the raw capture separately. For the illustrative PNG only, render PDFPage
// into exactly the rects reported by PDFView, respecting its visible clip.
func drawVisiblePDF(_ pdf: PDFView, onto output: NSBitmapImageRep, in panel: NSView) {
  guard let gc = NSGraphicsContext(bitmapImageRep: output) else { return }
  let cg = gc.cgContext
  cg.saveGState()
  defer { cg.restoreGState() }
  func convert(_ frame: NSRect) -> CGRect {
    let rect = panel.convert(frame, from: pdf)
    return CGRect(
      x: rect.minX, y: panel.bounds.height - rect.maxY, width: rect.width, height: rect.height)
  }
  cg.clip(to: convert(pdf.visibleRect))
  for page in pdf.visiblePages {
    let media = page.bounds(for: .cropBox)
    let rect = convert(pdf.convert(media, from: page))
    cg.saveGState()
    cg.setFillColor(NSColor.white.cgColor)
    cg.fill(rect)
    cg.translateBy(x: rect.minX, y: rect.minY)
    cg.scaleBy(x: rect.width / media.width, y: rect.height / media.height)
    page.draw(with: .cropBox, to: cg)
    cg.restoreGState()
  }
}
