import AppKit
import WebKit

/// An NSTextAttachment that remembers its exact original Markdown source so editing and saving remain 100% lossless.
final class RawSourceAttachment: NSTextAttachment {
    enum Kind: Equatable {
        case table
        case math(display: Bool)
    }

    let rawMarkdown: String
    let kind: Kind

    init(rawMarkdown: String, kind: Kind, image: NSImage, baselineOffset: CGFloat = 0) {
        self.rawMarkdown = rawMarkdown
        self.kind = kind
        super.init(data: nil, ofType: nil)
        self.image = image
        self.bounds = NSRect(x: 0, y: baselineOffset, width: image.size.width, height: image.size.height)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
}

extension WorkspaceMarkdown {
    /// Losslessly reconstructs the exact raw Markdown string from an NSTextStorage containing RawSourceAttachments.
    static func extractRawMarkdown(from attributed: NSAttributedString) -> String {
        let full = attributed.string as NSString
        var output = ""
        var index = 0
        while index < full.length {
            var effective = NSRange(location: 0, length: 0)
            if let attachment = attributed.attribute(.attachment, at: index, effectiveRange: &effective) as? RawSourceAttachment {
                output += attachment.rawMarkdown
                index = NSMaxRange(effective)
            } else {
                let nextEnd = min(full.length, effective.length > 0 ? NSMaxRange(effective) : index + 1)
                let slice = full.substring(with: NSRange(location: index, length: nextEnd - index))
                output += slice.replacingOccurrences(of: "\u{FFFC}", with: "")
                index = nextEnd
            }
        }
        return output
    }
}

// MARK: - Native Retina CoreGraphics Markdown Table Renderer

enum TableImageRenderer {
    private static let sepRegex = try! NSRegularExpression(pattern: #"^\|?[\s:\-\|]+\|?$"#)

    static func parse(_ block: String) -> (headers: [String], rows: [[String]])? {
        let lines = block.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard lines.count >= 2 else { return nil }
        let sepNS = lines[1] as NSString
        guard sepRegex.firstMatch(in: lines[1], range: NSRange(location: 0, length: sepNS.length)) != nil else { return nil }

        func splitCells(_ line: String) -> [String] {
            var s = line
            if s.hasPrefix("|") { s.removeFirst() }
            if s.hasSuffix("|") { s.removeLast() }
            return s.split(separator: "|", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
        }
        let headers = splitCells(lines[0])
        guard !headers.isEmpty else { return nil }
        let rows = lines.dropFirst(2).map { row -> [String] in
            var cells = splitCells(row)
            while cells.count < headers.count { cells.append("") }
            return Array(cells.prefix(headers.count))
        }
        return (headers, rows)
    }

    static func render(block: String, maxWidth: CGFloat, appearance: NSAppearance?) -> NSImage? {
        guard let parsed = parse(block) else { return nil }
        let isDark = appearance?.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let cols = parsed.headers.count
        let padX: CGFloat = 12
        let padY: CGFloat = 8
        let headerFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
        let cellFont = NSFont.systemFont(ofSize: 13, weight: .regular)
        let headerColor = isDark ? NSColor(srgbRed: 0.31, green: 0.82, blue: 0.77, alpha: 1) : NSColor(srgbRed: 0.055, green: 0.455, blue: 0.42, alpha: 1)
        let textColor = isDark ? NSColor(white: 0.92, alpha: 1) : NSColor(white: 0.14, alpha: 1)
        let headerBg = isDark ? NSColor(white: 1, alpha: 0.055) : NSColor(white: 0, alpha: 0.035)
        let zebraBg = isDark ? NSColor(white: 1, alpha: 0.022) : NSColor(white: 0, alpha: 0.014)
        let borderColor = isDark ? NSColor(white: 1, alpha: 0.12) : NSColor(white: 0, alpha: 0.10)

        let headAttrs: [NSAttributedString.Key: Any] = [.font: headerFont, .foregroundColor: headerColor]
        let cellAttrs: [NSAttributedString.Key: Any] = [.font: cellFont, .foregroundColor: textColor]

        // Measure natural column widths
        var colWidths = Array(repeating: CGFloat(56), count: cols)
        for c in 0..<cols {
            let hw = ceil((parsed.headers[c] as NSString).size(withAttributes: headAttrs).width) + padX * 2
            colWidths[c] = max(colWidths[c], hw)
            for r in parsed.rows {
                let cw = ceil((r[c] as NSString).size(withAttributes: cellAttrs).width) + padX * 2
                colWidths[c] = max(colWidths[c], cw)
            }
        }
        let availableW = max(240, maxWidth)
        let naturalTotal = colWidths.reduce(0, +)
        if naturalTotal > availableW {
            let scale = availableW / naturalTotal
            colWidths = colWidths.map { max(48, floor($0 * scale)) }
        } else if naturalTotal < availableW {
            let extra = (availableW - naturalTotal) / CGFloat(cols)
            colWidths = colWidths.map { $0 + extra }
        }
        let totalW = colWidths.reduce(0, +)

        // Compute wrapped row heights
        func rowHeight(_ cells: [String], attrs: [NSAttributedString.Key: Any]) -> CGFloat {
            var h: CGFloat = 20
            for c in 0..<cols {
                let rect = (cells[c] as NSString).boundingRect(
                    with: NSSize(width: max(24, colWidths[c] - padX * 2), height: 400),
                    options: [.usesLineFragmentOrigin, .usesFontLeading],
                    attributes: attrs
                )
                h = max(h, ceil(rect.height))
            }
            return h + padY * 2
        }

        let headerH = rowHeight(parsed.headers, attrs: headAttrs)
        let rowHeights = parsed.rows.map { rowHeight($0, attrs: cellAttrs) }
        let totalH = headerH + rowHeights.reduce(0, +)
        let size = NSSize(width: ceil(totalW), height: ceil(totalH))

        let image = NSImage(size: size, flipped: true) { bounds in
            let outer = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 8, yRadius: 8)
            NSGraphicsContext.saveGraphicsState()
            outer.addClip()

            // Header fill
            headerBg.setFill()
            NSRect(x: 0, y: 0, width: bounds.width, height: headerH).fill()

            // Draw header text
            var x: CGFloat = 0
            for c in 0..<cols {
                let cellRect = NSRect(x: x + padX, y: padY, width: colWidths[c] - padX * 2, height: headerH - padY * 2)
                (parsed.headers[c] as NSString).draw(with: cellRect, options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: headAttrs)
                x += colWidths[c]
            }

            // Draw body rows
            var y = headerH
            for (rIdx, row) in parsed.rows.enumerated() {
                let rh = rowHeights[rIdx]
                if rIdx % 2 == 1 {
                    zebraBg.setFill()
                    NSRect(x: 0, y: y, width: bounds.width, height: rh).fill()
                }
                borderColor.setStroke()
                let line = NSBezierPath()
                line.lineWidth = 0.75
                line.move(to: NSPoint(x: 0, y: y))
                line.line(to: NSPoint(x: bounds.width, y: y))
                line.stroke()

                var rx: CGFloat = 0
                for c in 0..<cols {
                    let cellRect = NSRect(x: rx + padX, y: y + padY, width: colWidths[c] - padX * 2, height: rh - padY * 2)
                    (row[c] as NSString).draw(with: cellRect, options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: cellAttrs)
                    rx += colWidths[c]
                }
                y += rh
            }

            // Subtle vertical column dividers
            borderColor.withAlphaComponent(0.55).setStroke()
            var vx: CGFloat = 0
            for c in 0..<(cols - 1) {
                vx += colWidths[c]
                let vline = NSBezierPath()
                vline.lineWidth = 0.5
                vline.move(to: NSPoint(x: vx, y: 0))
                vline.line(to: NSPoint(x: vx, y: bounds.height))
                vline.stroke()
            }

            NSGraphicsContext.restoreGraphicsState()
            borderColor.setStroke()
            outer.lineWidth = 1
            outer.stroke()
            return true
        }
        return image
    }
}

// MARK: - Local Offline KaTeX Formula Renderer (Shared Offscreen WKWebView)

@MainActor
final class MathImageRenderer: NSObject, WKNavigationDelegate {
    static let shared = MathImageRenderer()

    private var webView: WKWebView?
    private var ready = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var cache: [String: NSImage] = [:]
    private var queue: [(key: String, latex: String, display: Bool, isDark: Bool, maxWidth: CGFloat, cont: CheckedContinuation<NSImage?, Never>)] = []
    private var busy = false

    private var katexDir: URL? {
        if let res = Bundle.main.resourceURL?.appendingPathComponent("katex"),
           FileManager.default.fileExists(atPath: res.appendingPathComponent("katex.min.js").path) {
            return res
        }
        return nil
    }

    func render(latex: String, display: Bool, isDark: Bool, maxWidth: CGFloat) async -> NSImage? {
        let key = "\(display ? "B" : "I")|\(isDark ? "D" : "L")|\(Int(maxWidth))|\(latex)"
        if let cached = cache[key] { return cached }
        guard katexDir != nil else { return nil }
        return await withCheckedContinuation { cont in
            queue.append((key, latex, display, isDark, maxWidth, cont))
            drain()
        }
    }

    private func ensureLoaded() async {
        if ready { return }
        if webView == nil, let dir = katexDir {
            let config = WKWebViewConfiguration()
            let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 300), configuration: config)
            view.setValue(false, forKey: "drawsBackground")
            view.navigationDelegate = self
            webView = view
            let html = """
            <!doctype html>
            <html><head><meta charset="utf-8">
            <link rel="stylesheet" href="katex.min.css">
            <style>
              html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
              #box { display: inline-block; padding: 4px 6px; font-size: 15px; line-height: 1.25; }
              .katex-display { margin: 0 !important; }
            </style>
            <script src="katex.min.js"></script>
            </head><body><div id="box"></div></body></html>
            """
            view.loadHTMLString(html, baseURL: dir)
        }
        if !ready {
            await withCheckedContinuation { cont in waiters.append(cont) }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        ready = true
        let pending = waiters
        waiters.removeAll()
        for w in pending { w.resume() }
    }

    private func drain() {
        guard !busy, !queue.isEmpty else { return }
        busy = true
        let item = queue.removeFirst()
        Task {
            defer {
                self.busy = false
                self.drain()
            }
            if let cached = self.cache[item.key] {
                item.cont.resume(returning: cached)
                return
            }
            await self.ensureLoaded()
            guard let view = self.webView else {
                item.cont.resume(returning: nil)
                return
            }
            let fg = item.isDark ? "#EAECEF" : "#1D2024"
            let escapedData = (try? JSONEncoder().encode(item.latex)) ?? Data("\"\"".utf8)
            let escaped = String(decoding: escapedData, as: UTF8.self)
            let js = """
            (() => {
              const box = document.getElementById('box');
              box.style.color = '\(fg)';
              box.style.maxWidth = '\(Int(item.maxWidth))px';
              box.style.fontSize = '\(item.display ? 16 : 15)px';
              try {
                box.innerHTML = katex.renderToString(\(escaped), { displayMode: \(item.display ? "true" : "false"), throwOnError: false, trust: false });
              } catch (e) {
                box.textContent = \(escaped);
              }
              const r = box.getBoundingClientRect();
              return [Math.ceil(r.width), Math.ceil(r.height)];
            })()
            """
            guard let dims = try? await view.evaluateJavaScript(js) as? [NSNumber],
                  dims.count == 2 else {
                item.cont.resume(returning: nil)
                return
            }
            let w = max(8, CGFloat(truncating: dims[0]))
            let h = max(12, CGFloat(truncating: dims[1]))
            view.frame = NSRect(x: 0, y: 0, width: max(w + 16, 400), height: max(h + 16, 200))
            let snapConfig = WKSnapshotConfiguration()
            snapConfig.rect = NSRect(x: 0, y: 0, width: w, height: h)
            snapConfig.snapshotWidth = NSNumber(value: Double(w))
            if let img = try? await view.takeSnapshot(configuration: snapConfig) {
                img.size = NSSize(width: w, height: h)
                self.cache[item.key] = img
                item.cont.resume(returning: img)
            } else {
                item.cont.resume(returning: nil)
            }
        }
    }
}
