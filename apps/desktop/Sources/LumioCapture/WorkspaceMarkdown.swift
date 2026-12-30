import AppKit
import Markdown

/// Custom layout manager that draws background highlights tightly around text glyph height
/// using the exact baseline offset from AppKit's typesetter (sub-pixel accurate, never shifted above text).
final class TightPillLayoutManager: NSLayoutManager {
    override func fillBackgroundRectArray(
        _ rectArray: UnsafePointer<NSRect>,
        count rectCount: Int,
        forCharacterRange charRange: NSRange,
        color: NSColor
    ) {
        guard let storage = textStorage, rectCount > 0, storage.length > 0 else {
            super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: color)
            return
        }
        let safeLoc = min(charRange.location, storage.length - 1)
        let sampleFont = (storage.attribute(.font, at: safeLoc, effectiveRange: nil) as? NSFont)
            ?? NSFont.systemFont(ofSize: 15)
        let glyphRange = self.glyphRange(forCharacterRange: charRange, actualCharacterRange: nil)
        let firstGlyph = min(glyphRange.location, max(0, numberOfGlyphs - 1))
        let glyphLoc = location(forGlyphAt: firstGlyph)
        let padY: CGFloat = 1.5
        let pillHeight = ceil(sampleFont.ascender - sampleFont.descender) + padY * 2

        color.setFill()
        for i in 0..<rectCount {
            var rect = rectArray[i]
            // rect.origin.y is already in view coordinates (includes textContainerOrigin.y);
            // glyphLoc.y is the exact baseline offset from the line fragment's top.
            let baselineY = rect.origin.y + glyphLoc.y
            rect.origin.y = baselineY - sampleFont.ascender - padY
            rect.size.height = pillHeight
            let insetRect = rect.insetBy(dx: -2, dy: 0)
            NSBezierPath(roundedRect: insetRect, xRadius: 4, yRadius: 4).fill()
        }
    }
}

/// A display projection + Obsidian-style live Markdown highlighter.
enum WorkspaceMarkdown {
    static let accent = WorkspaceTheme.accentNS

    static func render(_ source: String, title: String? = nil, compact: Bool = false) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let bodySize: CGFloat = compact ? 13.5 : 15
        // Protect TeX underscores and backslashes from CommonMark. Keep unsupported math readable and copyable.
        let input = ProtectedMath(source)
        let doc = Document(parsing: input.text, options: [.disableSmartOpts])
        let body: Attributes = [
            .font: NSFont.systemFont(ofSize: bodySize, weight: .regular),
            .foregroundColor: NSColor.labelColor,
        ]

        func append(_ text: String, _ style: Attributes) {
            result.append(NSAttributedString(string: input.restore(text), attributes: style))
        }

        func inline(_ node: Markup, _ attributes: Attributes) {
            var style = attributes
            switch node {
            case let text as Markdown.Text:
                let raw = text.string as NSString
                var offset = 0
                if style[.link] == nil {
                    for match in wiki.matches(in: text.string, range: NSRange(location: 0, length: raw.length)) {
                        append(raw.substring(with: NSRange(location: offset, length: match.range.location - offset)), style)
                        let value = raw.substring(with: match.range(at: 1)).split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false)
                        let target = String(value[0].prefix { $0 != "#" }).trimmingCharacters(in: .whitespaces)
                        let caption = value.count > 1 ? String(value[1]).trimmingCharacters(in: .whitespaces) : ""
                        if !target.isEmpty && !target.contains(":") && !target.hasPrefix("//") {
                            append(caption.isEmpty ? target : caption, linked(style, to: input.restore(target)))
                        } else {
                            append(raw.substring(with: match.range), style)
                        }
                        offset = NSMaxRange(match.range)
                    }
                }
                append(raw.substring(from: offset), style)
            case let link as Markdown.Link:
                if let target = link.destination, safeTarget(target) { style = linked(style, to: target) }
            case let code as InlineCode:
                append(code.code, codeStyle(style, size: bodySize))
            case let html as InlineHTML:
                append(html.rawHTML, style)
            case is SoftBreak, is LineBreak:
                append("\n", style)
            case is Strong, is Emphasis:
                if let font = attributes[.font] as? NSFont {
                    style[.font] = NSFontManager.shared.convert(font, toHaveTrait: node is Strong ? .boldFontMask : .italicFontMask)
                }
            case is Strikethrough:
                style[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            case let image as Markdown.Image:
                if let target = image.source, target.hasPrefix("lumio:art_"), safeTarget(target) {
                    style = linked(style, to: target)
                }
                if image.childCount == 0 { append("▧", style) }
            default: break
            }
            for child in node.children { inline(child, style) }
        }

        func tableTabStops(for table: Markdown.Table, depth: Int) -> [NSTextTab] {
            let headFont = NSFont.systemFont(ofSize: bodySize - 1, weight: .semibold)
            let rowFont = NSFont.systemFont(ofSize: bodySize - 1, weight: .regular)
            var widths: [CGFloat] = []

            func measureRow(_ row: Markup, font: NSFont) {
                for (i, cell) in row.children.enumerated() {
                    let text = (cell as? Markdown.Table.Cell)?.plainText ?? ""
                    let w = ceil((input.restore(text) as NSString).size(withAttributes: [.font: font]).width)
                    if i >= widths.count { widths.append(w) }
                    else { widths[i] = max(widths[i], w) }
                }
            }
            measureRow(table.head, font: headFont)
            for row in table.body.children { measureRow(row, font: rowFont) }

            var stops: [NSTextTab] = []
            var cursor: CGFloat = CGFloat(depth) * 18
            let gutter: CGFloat = compact ? 18 : 26
            for w in widths.dropLast() {
                cursor += max(w, compact ? 44 : 60) + gutter
                stops.append(NSTextTab(textAlignment: .left, location: cursor))
            }
            return stops
        }

        func block(_ node: Markup, depth: Int = 0, prefix: String = "", quote: Bool = false, stops: [NSTextTab]? = nil) {
            if node is UnorderedList || node is OrderedList {
                let start = (node as? OrderedList)?.startIndex
                for (i, item) in node.children.enumerated() {
                    let bullet = (item as? ListItem)?.checkbox.map { $0 == .checked ? "☑" : "☐" }
                        ?? start.map { "\($0 + UInt(i))." } ?? "•"
                    for (j, child) in item.children.enumerated() {
                        block(child, depth: depth + 1, prefix: j == 0 ? bullet + "  " : "", quote: quote)
                    }
                }
                return
            }
            if node is BlockQuote {
                for item in node.children { block(item, depth: depth + 1, prefix: "▏ ", quote: true) }
                return
            }
            if let table = node as? Markdown.Table {
                let computed = tableTabStops(for: table, depth: depth)
                block(table.head, depth: depth, stops: computed)
                for row in table.body.children { block(row, depth: depth, stops: computed) }
                return
            }
            let para = NSMutableParagraphStyle()
            para.lineHeightMultiple = compact ? 1.46 : 1.60
            para.paragraphSpacing = compact ? 7 : 12
            let indent = CGFloat(depth) * 18
            para.firstLineHeadIndent = indent
            para.headIndent = indent + (prefix.isEmpty ? 0 : 18)

            var style = body
            style[.paragraphStyle] = para
            if quote {
                style[.foregroundColor] = NSColor.secondaryLabelColor
            }
            if !prefix.isEmpty {
                var prefixStyle = style
                if quote { prefixStyle[.foregroundColor] = accent }
                append(prefix, prefixStyle)
            }
            switch node {
            case let heading as Heading:
                let scale: CGFloat = heading.level == 1 ? 1.40 : (heading.level == 2 ? 1.18 : 1.06)
                para.lineHeightMultiple = 1.30
                para.paragraphSpacingBefore = result.length > 0 ? (compact ? 8 : (heading.level == 1 ? 18 : 15)) : 0
                para.paragraphSpacing = compact ? 5 : 8
                style[.font] = NSFont.systemFont(ofSize: bodySize * scale, weight: .semibold)
                if heading.level == 1 { style[.kern] = -0.3 }
                if heading.level == 2 { style[.foregroundColor] = accent }
                inline(heading, style)
            case let code as CodeBlock:
                para.lineHeightMultiple = 1.38
                para.firstLineHeadIndent = indent + 10
                para.headIndent = indent + 10
                para.paragraphSpacingBefore = compact ? 4 : 6
                para.paragraphSpacing = compact ? 8 : 12
                append(code.code.dropLast(code.code.last == "\n" ? 1 : 0).description, codeBlockStyle(style, size: bodySize))
            case let html as HTMLBlock:
                append(html.rawHTML, style)
            case is ThematicBreak:
                style[.foregroundColor] = WorkspaceTheme.borderSubtleNS
                append("──────────────────", style)
            case is Markdown.Table.Head, is Markdown.Table.Row:
                para.lineHeightMultiple = 1.42
                para.paragraphSpacing = 6
                para.tabStops = stops ?? []
                para.defaultTabInterval = compact ? 88 : 124
                style[.font] = NSFont.systemFont(ofSize: bodySize - 1, weight: node is Markdown.Table.Head ? .semibold : .regular)
                if node is Markdown.Table.Head {
                    style[.foregroundColor] = accent
                }
                for (i, cell) in node.children.enumerated() {
                    if i > 0 { append("\t", style) }
                    inline(cell, style)
                }
            default:
                inline(node, style)
            }
            append("\n", style)
        }

        for (i, node) in doc.children.enumerated() {
            if i == 0, let title, let heading = node as? Heading, heading.level == 1,
               input.restore(heading.plainText).trimmingCharacters(in: .whitespaces) == title.trimmingCharacters(in: .whitespaces) {
                continue
            }
            block(node)
        }
        if result.length > 0 { result.deleteCharacters(in: NSRange(location: result.length - 1, length: 1)) }
        return result
    }

    /// Obsidian-style Live Preview styling applied in-place without mutating characters (lossless editing).
    /// Syntax markers (`# `, `**`, `*`, `` ` ``, `[[`, `]]`, `[...](url)`) are hidden on inactive lines
    /// and revealed smoothly only on the line where the cursor currently sits (`activeRange`).
    static func applyLiveStyling(to storage: NSTextStorage, activeRange: NSRange? = nil) {
        let fullText = storage.string
        let ns = fullText as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        guard fullRange.length > 0 else { return }

        let activeLine: NSRange? = activeRange.map { ns.lineRange(for: NSRange(location: min($0.location, ns.length), length: 0)) }
        let hiddenSyntax: Attributes = [
            .font: NSFont.systemFont(ofSize: 0.01),
            .foregroundColor: NSColor.clear,
        ]
        let revealedSyntax: Attributes = [
            .foregroundColor: NSColor.tertiaryLabelColor,
        ]
        func isOnActiveLine(_ range: NSRange) -> Bool {
            guard let activeLine else { return false }
            return NSIntersectionRange(activeLine, range).length > 0 || (range.location >= activeLine.location && range.location <= NSMaxRange(activeLine))
        }
        /// Token-level Live Preview check: inline syntax (links, bold, italic, code, math)
        /// only expands when the cursor or selection is strictly INSIDE that token (not merely on the same paragraph).
        func isCursorInside(_ range: NSRange) -> Bool {
            guard let activeRange else { return false }
            if activeRange.length > 0 {
                return NSIntersectionRange(activeRange, range).length > 0
            }
            return activeRange.location > range.location && activeRange.location < NSMaxRange(range)
        }
        func styleBlockMarker(_ range: NSRange, matchRange: NSRange) {
            guard range.length > 0 else { return }
            if isOnActiveLine(matchRange) {
                storage.addAttributes(revealedSyntax, range: range)
            } else {
                storage.addAttributes(hiddenSyntax, range: range)
            }
        }
        func styleMarker(_ range: NSRange, matchRange: NSRange) {
            guard range.length > 0 else { return }
            if isCursorInside(matchRange) {
                storage.addAttributes(revealedSyntax, range: range)
            } else {
                storage.addAttributes(hiddenSyntax, range: range)
            }
        }

        let bodySize: CGFloat = 15
        let basePara = NSMutableParagraphStyle()
        basePara.lineHeightMultiple = 1.60
        basePara.paragraphSpacing = 6

        storage.beginEditing()
        storage.setAttributes([
            .font: NSFont.systemFont(ofSize: bodySize, weight: .regular),
            .foregroundColor: NSColor.labelColor,
            .paragraphStyle: basePara,
        ], range: fullRange)

        // Headings (# .. ####)
        for match in liveHeading.matches(in: fullText, range: fullRange) {
            let hashes = ns.substring(with: match.range(at: 1)).count
            let scale: CGFloat = hashes == 1 ? 1.40 : (hashes == 2 ? 1.18 : 1.07)
            let para = NSMutableParagraphStyle()
            para.lineHeightMultiple = 1.32
            para.paragraphSpacingBefore = match.range.location > 0 ? 14 : 0
            para.paragraphSpacing = 6
            storage.addAttributes([
                .font: NSFont.systemFont(ofSize: bodySize * scale, weight: .semibold),
                .foregroundColor: hashes == 2 ? accent : NSColor.labelColor,
                .paragraphStyle: para,
            ], range: match.range)
            // Hide `# ` prefix (hashes + trailing spaces) on inactive lines
            let prefixRange = NSRange(location: match.range.location, length: match.range(at: 2).location - match.range.location)
            styleBlockMarker(prefixRange, matchRange: match.range)
        }

        // Blockquotes (> ...)
        for match in liveQuote.matches(in: fullText, range: fullRange) {
            let para = NSMutableParagraphStyle()
            para.lineHeightMultiple = 1.56
            para.firstLineHeadIndent = 14
            para.headIndent = 14
            para.paragraphSpacing = 6
            storage.addAttributes([
                .foregroundColor: NSColor.secondaryLabelColor,
                .paragraphStyle: para,
            ], range: match.range)
            storage.addAttribute(.foregroundColor, value: accent, range: match.range(at: 1))
        }

        // Bold (**text**)
        for match in liveBold.matches(in: fullText, range: fullRange) {
            storage.addAttribute(.font, value: NSFont.systemFont(ofSize: bodySize, weight: .semibold), range: match.range)
            styleMarker(match.range(at: 1), matchRange: match.range)
            styleMarker(match.range(at: 3), matchRange: match.range)
        }

        // Italic (*text*)
        for match in liveItalic.matches(in: fullText, range: fullRange) {
            let italicFont = NSFontManager.shared.convert(NSFont.systemFont(ofSize: bodySize), toHaveTrait: .italicFontMask)
            storage.addAttribute(.font, value: italicFont, range: match.range)
            styleMarker(match.range(at: 1), matchRange: match.range)
            styleMarker(match.range(at: 3), matchRange: match.range)
        }

        // Inline code (`code`)
        for match in liveInlineCode.matches(in: fullText, range: fullRange) {
            let contentRange = match.range(at: 1)
            storage.addAttributes([
                .font: NSFont.monospacedSystemFont(ofSize: bodySize - 1.5, weight: .regular),
                .backgroundColor: WorkspaceTheme.codeBlockNS,
            ], range: contentRange)
            let openTick = NSRange(location: match.range.location, length: 1)
            let closeTick = NSRange(location: NSMaxRange(match.range) - 1, length: 1)
            styleMarker(openTick, matchRange: match.range)
            styleMarker(closeTick, matchRange: match.range)
        }

        // Fenced code blocks (``` ... ```)
        for match in liveFencedCode.matches(in: fullText, range: fullRange) {
            let para = NSMutableParagraphStyle()
            para.lineHeightMultiple = 1.38
            para.firstLineHeadIndent = 12
            para.headIndent = 12
            para.paragraphSpacing = 4
            storage.addAttributes([
                .font: NSFont.monospacedSystemFont(ofSize: bodySize - 1.5, weight: .regular),
                .foregroundColor: NSColor.labelColor.withAlphaComponent(0.92),
                .paragraphStyle: para,
            ], range: match.range)
            styleMarker(match.range(at: 1), matchRange: match.range(at: 1))
            styleMarker(match.range(at: 3), matchRange: match.range(at: 3))
        }

        // Unordered & Ordered Lists (- item, * item, 1. item, - [ ] task)
        for match in liveListItem.matches(in: fullText, range: fullRange) {
            let indentSpaces = match.range(at: 1).length
            let depth = CGFloat(indentSpaces / 2)
            let para = NSMutableParagraphStyle()
            para.lineHeightMultiple = 1.58
            para.firstLineHeadIndent = 10 + depth * 16
            para.headIndent = 26 + depth * 16
            para.paragraphSpacing = 5
            storage.addAttribute(.paragraphStyle, value: para, range: match.range)
            storage.addAttributes([
                .foregroundColor: accent,
                .font: NSFont.systemFont(ofSize: bodySize, weight: .semibold),
            ], range: match.range(at: 2))
        }

        // Block Math ($$ ... $$) — serif italic centered display, hiding $$ on inactive lines
        let mathBlockFont = NSFont(name: "Georgia-Italic", size: bodySize + 0.5)
            ?? NSFontManager.shared.convert(NSFont.systemFont(ofSize: bodySize + 0.5), toHaveTrait: .italicFontMask)
        let mathInlineFont = NSFont(name: "Georgia-Italic", size: bodySize)
            ?? NSFontManager.shared.convert(NSFont.systemFont(ofSize: bodySize), toHaveTrait: .italicFontMask)
        for match in liveBlockMath.matches(in: fullText, range: fullRange) {
            let para = NSMutableParagraphStyle()
            para.alignment = .center
            para.lineHeightMultiple = 1.45
            para.paragraphSpacingBefore = 8
            para.paragraphSpacing = 10
            storage.addAttributes([
                .font: mathBlockFont,
                .foregroundColor: NSColor.labelColor,
                .paragraphStyle: para,
            ], range: match.range)
            styleMarker(match.range(at: 1), matchRange: match.range)
            styleMarker(match.range(at: 3), matchRange: match.range)
        }

        // Inline Math ($ ... $) — serif italic, hiding $ on inactive lines
        for match in liveInlineMath.matches(in: fullText, range: fullRange) {
            storage.addAttributes([
                .font: mathInlineFont,
                .foregroundColor: NSColor.labelColor,
            ], range: match.range(at: 2))
            styleMarker(match.range(at: 1), matchRange: match.range)
            styleMarker(match.range(at: 3), matchRange: match.range)
        }

        // Markdown tables (monospace aligned columns + accented header + subtle separator rule)
        let tableRows = liveTableRow.matches(in: fullText, range: fullRange)
        for (idx, match) in tableRows.enumerated() {
            let rowText = ns.substring(with: match.range)
            let isSeparator = liveTableSep.firstMatch(in: rowText, range: NSRange(location: 0, length: (rowText as NSString).length)) != nil
            let nextIsSep: Bool = (idx + 1 < tableRows.count) && {
                let nextText = ns.substring(with: tableRows[idx + 1].range)
                return liveTableSep.firstMatch(in: nextText, range: NSRange(location: 0, length: (nextText as NSString).length)) != nil
            }()
            let para = NSMutableParagraphStyle()
            para.lineHeightMultiple = isSeparator ? 0.9 : 1.42
            para.paragraphSpacing = isSeparator ? 4 : 5
            if isSeparator {
                storage.addAttributes([
                    .font: NSFont.monospacedSystemFont(ofSize: bodySize - 3, weight: .regular),
                    .foregroundColor: WorkspaceTheme.borderSubtleNS,
                    .paragraphStyle: para,
                ], range: match.range)
            } else if nextIsSep {
                storage.addAttributes([
                    .font: NSFont.monospacedSystemFont(ofSize: bodySize - 1.5, weight: .semibold),
                    .foregroundColor: accent,
                    .paragraphStyle: para,
                ], range: match.range)
            } else {
                storage.addAttributes([
                    .font: NSFont.monospacedSystemFont(ofSize: bodySize - 1.5, weight: .regular),
                    .paragraphStyle: para,
                ], range: match.range)
            }
        }

        // Wiki links ([[target]] or [[target|alias]]) -> hide brackets & target| on inactive lines
        for match in wiki.matches(in: fullText, range: fullRange) {
            let innerRange = match.range(at: 1)
            let inner = ns.substring(with: innerRange)
            let parts = inner.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false)
            let target = String(parts[0].prefix { $0 != "#" }).trimmingCharacters(in: .whitespaces)
            guard !target.isEmpty, !target.contains(":"), !target.hasPrefix("//") else { continue }
            storage.addAttributes([
                .link: target,
                .foregroundColor: accent,
            ], range: match.range)
            let openLen = innerRange.location - match.range.location
            let closeLoc = NSMaxRange(innerRange)
            let closeLen = NSMaxRange(match.range) - closeLoc
            if parts.count > 1, let pipe = inner.firstIndex(of: "|") {
                let prefixLen = inner.distance(from: inner.startIndex, to: pipe) + 1
                styleMarker(NSRange(location: match.range.location, length: openLen + prefixLen), matchRange: match.range)
            } else {
                styleMarker(NSRange(location: match.range.location, length: openLen), matchRange: match.range)
            }
            styleMarker(NSRange(location: closeLoc, length: closeLen), matchRange: match.range)
        }

        // Explicit Markdown links [label](target) -> hide `[` and `](target)` on inactive lines
        for match in liveLink.matches(in: fullText, range: fullRange) {
            let labelRange = match.range(at: 1)
            let target = ns.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespaces)
            guard safeTarget(target) else { continue }
            storage.addAttributes([
                .link: target,
                .foregroundColor: accent,
            ], range: match.range)
            styleMarker(NSRange(location: match.range.location, length: 1), matchRange: match.range)
            let tailLoc = NSMaxRange(labelRange)
            styleMarker(NSRange(location: tailLoc, length: NSMaxRange(match.range) - tailLoc), matchRange: match.range)
        }

        storage.endEditing()
    }

    private typealias Attributes = [NSAttributedString.Key: Any]
    private static let wiki = try! NSRegularExpression(pattern: #"(?:\[\[|【【)([^\]\n】]{1,1024})(?:\]\]|】】)"#)
    private static let liveHeading = try! NSRegularExpression(pattern: #"(?m)^(#{1,4})\s+(.+)$"#)
    private static let liveQuote = try! NSRegularExpression(pattern: #"(?m)^(>\s?)(.+)$"#)
    private static let liveBold = try! NSRegularExpression(pattern: #"(\*\*)([^\*\n]+)(\*\*)"#)
    private static let liveItalic = try! NSRegularExpression(pattern: #"(?<!\*)(\*)([^\*\n]+)(\*)(?!\*)"#)
    private static let liveInlineCode = try! NSRegularExpression(pattern: #"`([^`\n]+)`"#)
    private static let liveFencedCode = try! NSRegularExpression(pattern: #"(?m)(^```[^\n]*\n)([\s\S]*?)(\n```[ \t]*$)"#)
    private static let liveListItem = try! NSRegularExpression(pattern: #"(?m)^([ \t]*)([-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?"#)
    private static let liveBlockMath = try! NSRegularExpression(pattern: #"(\$\$)([\s\S]+?)(\$\$)"#)
    private static let liveInlineMath = try! NSRegularExpression(pattern: #"(?<!\$|\\)(\$)([^\$\n]+?)(\$)(?!\$)"#)
    private static let liveTableRow = try! NSRegularExpression(pattern: #"(?m)^\|.+\|$"#)
    private static let liveTableSep = try! NSRegularExpression(pattern: #"^\|[\s:\-\|]+\|$"#)
    private static let liveLink = try! NSRegularExpression(pattern: #"\[([^\]\n]+)\]\(([^\)\n]+)\)"#)

    static func safeTarget(_ target: String) -> Bool {
        guard target.utf8.count <= 2048, !target.hasPrefix("//"), !target.contains("\\"),
              !target.contains(where: { $0.isNewline }), let url = URLComponents(string: target),
              url.user == nil, url.password == nil else { return false }
        switch url.scheme?.lowercased() {
        case "https", "http": return !(url.host ?? "").isEmpty
        case "lumio": return url.host == nil && !url.path.isEmpty && !url.path.contains("/")
        case nil: return url.host == nil && url.path.lowercased().hasSuffix(".md")
        default: return false
        }
    }

    private static func linked(_ style: Attributes, to target: String) -> Attributes {
        var attributes = style
        attributes[.link] = target
        attributes[.foregroundColor] = accent
        return attributes
    }

    private static func codeStyle(_ style: Attributes, size: CGFloat) -> Attributes {
        var attributes = style
        attributes[.font] = NSFont.monospacedSystemFont(ofSize: size - 1.5, weight: .regular)
        attributes[.backgroundColor] = WorkspaceTheme.codeBlockNS
        return attributes
    }

    private static func codeBlockStyle(_ style: Attributes, size: CGFloat) -> Attributes {
        var attributes = style
        attributes[.font] = NSFont.monospacedSystemFont(ofSize: size - 1.5, weight: .regular)
        attributes[.backgroundColor] = WorkspaceTheme.codeBlockNS
        attributes[.foregroundColor] = NSColor.labelColor.withAlphaComponent(0.92)
        return attributes
    }
}

private struct ProtectedMath {
    private static let spans = try! NSRegularExpression(pattern: #"(?<!\\)\$\$[^$]{1,4096}\$\$|(?<!\\)\$[^$\n]{1,4096}\$"#)
    private let values: [String]
    let text: String

    init(_ source: String) {
        guard source.contains("$"), !source.contains("\u{E000}") else { text = source; values = []; return }
        let ns = source as NSString
        var found = [String]()
        var output = ""
        var offset = 0
        for match in Self.spans.matches(in: source, range: NSRange(location: 0, length: ns.length)) {
            output += ns.substring(with: NSRange(location: offset, length: match.range.location - offset))
            output += "\u{E000}\(found.count)\u{E000}"
            found.append(ns.substring(with: match.range))
            offset = NSMaxRange(match.range)
        }
        text = output + ns.substring(from: offset)
        values = found
    }

    func restore(_ string: String) -> String {
        guard !values.isEmpty, string.contains("\u{E000}") else { return string }
        return string.components(separatedBy: "\u{E000}").enumerated().map { index, part in
            if index % 2 == 1, let n = Int(part), values.indices.contains(n) { return values[n] }
            return part
        }.joined()
    }
}
