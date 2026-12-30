import AppKit
import PDFKit
import SwiftUI

struct ReaderPage: Identifiable, Equatable {
    let id: String
    let title: String
    let markdown: String?
    let pdf: Data?
    var editable: Bool = false
    var saveStatus: String? = nil
    var backlinkCount: Int = 0
}

struct WorkspaceReader: NSViewRepresentable {
    let deskID: String
    let pages: [ReaderPage]
    let selectedID: String?
    @Binding var positions: [String: Double]
    let select: (String) -> Void
    let openLink: (String) -> Void
    let close: (String) -> Void
    let switchDesk: (Int) -> Void
    var onEditBody: ((String, String) -> Void)? = nil
    var onPreviewLink: ((String) async -> (title: String, snippet: String)?)? = nil
    var onBacklinks: ((String) -> WorkNoteLinks?)? = nil

    func makeNSView(context: Context) -> ReaderStrip { ReaderStrip(frame: .zero) }
    func updateNSView(_ view: ReaderStrip, context: Context) { view.apply(self) }
}

/// Positions store a fractional page horizontally, points within a note and page number in a PDF.
/// Trackpad momentum never changes desks, and each direct gesture advances at most once.
struct DeskGesture {
    private var distance = 0.0
    private var last = -1.0
    private var consumed = false

    mutating func step(delta: Double, at time: TimeInterval, begins: Bool, momentum: Bool) -> Int? {
        if momentum { return nil }
        if begins || time - last > 0.23 {
            distance = 0
            consumed = false
        }
        last = time
        if consumed { return nil }
        if delta * distance < 0 { distance = 0 }
        distance += delta
        guard abs(distance) >= 55 else { return nil }
        consumed = true
        return distance > 0 ? 1 : -1
    }
}

private class TopDown: NSView {
    override var isFlipped: Bool { true }
}

final class ReaderStrip: NSScrollView {
    private let row = TopDown()
    private var cards = [Paper]()
    private var previous: (desk: String, cards: [Paper])?
    private var input: WorkspaceReader?
    private var monitor: Any?
    private var gesture = DeskGesture()
    private var saveXWork: DispatchWorkItem?
    private var horizontal: Bool?
    private var pageIndex = 0.0
    private var strideWidth: CGFloat = 1
    private var lastSize = NSSize.zero
    private var needsReveal = false
    private var gap: CGFloat { 18 }

    override init(frame: NSRect) {
        super.init(frame: frame)
        drawsBackground = false
        hasHorizontalScroller = false
        hasVerticalScroller = false
        horizontalScrollElasticity = .allowed
        verticalScrollElasticity = .none
        documentView = row
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        guard window != nil else { saveXWork?.cancel(); return }
        // PDFKit's internal scroll view consumes both axes. Route only events over this reader.
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .leftMouseDown]) { [weak self] event in
            guard let self, let window, event.window === window, !isHiddenOrHasHiddenAncestor,
                  visibleRect.contains(convert(event.locationInWindow, from: nil)) else { return event }
            let point = row.convert(event.locationInWindow, from: nil)
            let card = cards.first { $0.frame.contains(point) }
            if event.type == .leftMouseDown {
                if let card { focus(card) }
                return event
            }
            return route(event, card: card, y: point.y) ? nil : event
        }
    }

    private func focus(_ card: Paper) {
        if let input, input.selectedID != card.page.id { input.select(card.page.id) }
    }

    func apply(_ next: WorkspaceReader) {
        let changedDesk = input?.deskID != next.deskID
        let oldContent = input?.pages.map { ($0.id, $0.title, $0.markdown, $0.pdf, $0.editable) }
        let newContent = next.pages.map { ($0.id, $0.title, $0.markdown, $0.pdf, $0.editable) }
        let changedPages = changedDesk || oldContent?.count != newContent.count || zip(oldContent ?? [], newContent).contains {
            $0.0 != $1.0 || $0.1 != $1.1 || $0.2 != $1.2 || $0.3 != $1.3 || $0.4 != $1.4
        }
        let changedFocus = changedDesk || input?.selectedID != next.selectedID
        let oldDesk = input?.deskID
        input = next

        if changedDesk {
            saveXWork?.cancel()
            pageIndex = max(0, next.positions["\(next.deskID)/x"] ?? 0)
        }
        if changedPages {
            var remaining = cards
            if changedDesk, let oldDesk {
                remaining = previous?.desk == next.deskID ? previous?.cards ?? [] : []
                previous = (oldDesk, cards)
                cards.forEach { $0.removeFromSuperview() }
            }
            cards = next.pages.map { page in
                if let index = remaining.firstIndex(where: { $0.matchesContent(of: page) }) {
                    let reused = remaining.remove(at: index)
                    reused.updateMeta(saveStatus: page.saveStatus, backlinkCount: page.backlinkCount)
                    if reused.superview !== row { row.addSubview(reused) }
                    return reused
                }
                let key = "\(next.deskID)/\(page.id)/\(page.pdf == nil ? "y" : "pdf")"
                let card = Paper(page: page, initial: next.positions[key] ?? 0)
                card.close = { [weak self] in self?.input?.close(page.id) }
                card.link = { [weak self] value in self?.input?.openLink(value) }
                card.record = { [weak self] y in self?.record(y, key: key) }
                card.onEditBody = { [weak self] text in self?.input?.onEditBody?(page.id, text) }
                card.onPreviewLink = { [weak self] target in await self?.input?.onPreviewLink?(target) }
                card.onBacklinks = { [weak self] in self?.input?.onBacklinks?(page.id) }
                row.addSubview(card)
                return card
            }
            remaining.forEach { $0.removeFromSuperview() }
            lastSize = .zero
        } else {
            // Update lightweight header metadata (save status / backlink badge) without rebuilding or re-laying out text views!
            for (card, page) in zip(cards, next.pages) {
                card.updateMeta(saveStatus: page.saveStatus, backlinkCount: page.backlinkCount)
            }
        }
        if changedFocus || changedPages {
            for card in cards { card.focused = card.page.id == next.selectedID }
            needsReveal = changedFocus || (!changedDesk && changedPages)
            needsLayout = true
        }
    }

    private func record(_ value: Double, key: String) {
        guard let input, value.isFinite, input.positions[key] != value else { return }
        input.positions[key] = value
    }

    override func layout() {
        super.layout()
        let size = contentSize
        guard size.width > 0, size.height > 0, let input else { return }
        if size != lastSize {
            lastSize = size
            // Consistent comfortable editorial card width (free horizontal flow, no forced 50/50 split)
            let width: CGFloat
            if cards.count == 1 {
                width = min(size.width, 780)
            } else if size.width >= 960 {
                width = min(max(540, size.width * 0.56), 680)
            } else {
                width = min(size.width, 640)
            }
            strideWidth = width + gap
            let left = cards.count == 1 ? (size.width - width) / 2 : 0
            row.frame.size = NSSize(width: max(size.width, strideWidth * CGFloat(cards.count) - gap), height: size.height)
            for (index, card) in cards.enumerated() {
                card.frame = NSRect(x: left + CGFloat(index) * strideWidth, y: 0, width: width, height: size.height)
            }
            move(to: pageIndex, animated: false)
            needsReveal = true
        }
        if needsReveal {
            needsReveal = false
            if let card = cards.first(where: { $0.page.id == input.selectedID }) {
                let animate = window != nil && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
                if card.frame.minX < contentView.bounds.minX - 1 {
                    move(to: card.frame.minX / strideWidth, animated: animate)
                } else if card.frame.maxX > contentView.bounds.maxX + 1 {
                    move(to: (card.frame.maxX - size.width) / strideWidth, animated: animate)
                }
            }
        }
    }

    private func move(to index: CGFloat, animated: Bool) {
        let maxX = max(0, row.frame.width - contentSize.width)
        let x = max(0, min(index * strideWidth, maxX))
        pageIndex = strideWidth > 0 ? x / strideWidth : 0
        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.contentView.animator().setBoundsOrigin(NSPoint(x: x, y: 0))
            }
        } else {
            contentView.scroll(to: NSPoint(x: x, y: 0))
            reflectScrolledClipView(contentView)
        }
    }

    override func scrollWheel(with event: NSEvent) {
        // Vertical desk switching is handled exclusively in route().
    }

    private func route(_ event: NSEvent, card: Paper?, y: CGFloat) -> Bool {
        let dx = -event.scrollingDeltaX
        let dy = -event.scrollingDeltaY
        if event.phase.contains(.began) || (event.phase.isEmpty && event.momentumPhase.isEmpty) { horizontal = nil }
        if horizontal == nil && max(abs(dx), abs(dy)) > 0 { horizontal = abs(dx) > abs(dy) }
        let factor: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 18
        if horizontal == true {
            if dx != 0 { slide(dx * factor) }
            return true
        }
        if card != nil, y >= Paper.headerHeight {
            // Let the inner document scroll view handle vertical scrolling natively at full 120Hz speed!
            return false
        }
        if let step = gesture.step(delta: dy * factor, at: event.timestamp, begins: event.phase.contains(.began),
                                   momentum: !event.momentumPhase.isEmpty) {
            input?.switchDesk(step)
        }
        return true
    }

    /// Free, stepless horizontal glide (no forced magnetic snap-back).
    func slide(_ dx: CGFloat) {
        guard row.frame.width - contentSize.width > 1, let input else { return }
        let maxX = max(0, row.frame.width - contentSize.width)
        let nextX = max(0, min(contentView.bounds.minX + dx, maxX))
        pageIndex = strideWidth > 0 ? nextX / strideWidth : 0
        contentView.scroll(to: NSPoint(x: nextX, y: 0))
        reflectScrolledClipView(contentView)

        saveXWork?.cancel()
        let desk = input.deskID
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.input?.deskID == desk else { return }
            let rounded = self.pageIndex.rounded()
            self.record(rounded, key: "\(desk)/x")
            let viewport = NSRect(x: self.contentView.bounds.minX, y: 0, width: self.contentSize.width, height: self.contentSize.height)
            let visible = self.cards.filter { viewport.intersection($0.frame).width > $0.frame.width * 0.45 }
            if !visible.contains(where: { $0.page.id == self.input?.selectedID }),
               let card = dx > 0 ? visible.last : visible.first { self.focus(card) }
        }
        saveXWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.14, execute: work)
    }
}

private final class Paper: TopDown, NSTextViewDelegate, PDFViewDelegate {
    static let headerHeight: CGFloat = 44
    let page: ReaderPage
    private let focusBar = NSView()
    private let headerDivider = NSView()
    private let title = NSTextField(labelWithString: "")
    private let statusLabel = NSTextField(labelWithString: "")
    private let backlinksButton = NSButton(title: "", target: nil, action: nil)
    private let dismiss = NSButton(image: NSImage(systemSymbolName: "xmark", accessibilityDescription: "关闭笔记")!, target: nil, action: nil)
    private let indicator = NSImageView()
    private var textScroll: NSScrollView?
    private var textView: NSTextView?
    private var pdfView: PDFView?
    private var spinner: NSProgressIndicator?
    private var restore: Double?
    private var lastBodySize: NSSize = .zero
    private var isStylingLive = false
    private var lastActiveLine: NSRange?
    private var lastSelection: NSRange?
    private var richRenderTask: Task<Void, Never>?
    private var hoverTracking: NSTrackingArea?
    private var hoverTarget: String?
    private var hoverTask: Task<Void, Never>?
    private var hoverPopover: NSPopover?
    private var backlinksPopover: NSPopover?
    var close: (() -> Void)?
    var link: ((String) -> Void)?
    var record: ((Double) -> Void)?
    var onEditBody: ((String) -> Void)?
    var onPreviewLink: ((String) async -> (title: String, snippet: String)?)?
    var onBacklinks: (() -> WorkNoteLinks?)?
    var focused = false { didSet { if focused != oldValue { updateFocus() } } }

    init(page: ReaderPage, initial: Double) {
        self.page = page
        restore = initial
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = WorkspaceTheme.paperCornerRadius
        layer?.cornerCurve = .continuous
        layer?.masksToBounds = true
        layer?.borderWidth = 1

        focusBar.wantsLayer = true
        addSubview(focusBar)
        headerDivider.wantsLayer = true
        addSubview(headerDivider)

        indicator.image = NSImage(systemSymbolName: page.pdf == nil ? "doc.text" : "doc.richtext", accessibilityDescription: nil)
        indicator.imageScaling = .scaleProportionallyDown
        addSubview(indicator)

        title.stringValue = page.title
        title.toolTip = page.title
        title.font = .systemFont(ofSize: 14.5, weight: .semibold)
        title.lineBreakMode = .byTruncatingTail
        addSubview(title)

        statusLabel.font = .systemFont(ofSize: 11, weight: .medium)
        statusLabel.textColor = .tertiaryLabelColor
        statusLabel.alignment = .right
        statusLabel.isHidden = true
        addSubview(statusLabel)

        backlinksButton.target = self
        backlinksButton.action = #selector(toggleBacklinksPopover)
        backlinksButton.isBordered = false
        backlinksButton.font = .systemFont(ofSize: 11, weight: .medium)
        backlinksButton.contentTintColor = WorkspaceTheme.accentNS
        backlinksButton.toolTip = "查看反向链接"
        backlinksButton.isHidden = true
        addSubview(backlinksButton)

        dismiss.target = self
        dismiss.action = #selector(closePage)
        dismiss.isBordered = false
        dismiss.contentTintColor = .secondaryLabelColor
        dismiss.toolTip = "从书桌移除"
        addSubview(dismiss)

        if let data = page.pdf, let document = PDFDocument(data: data), document.pageCount > 0 {
            let pdf = PDFView(frame: .zero)
            pdf.displayMode = .singlePageContinuous
            pdf.displayDirection = .vertical
            pdf.displaysPageBreaks = true
            pdf.pageShadowsEnabled = false
            pdf.backgroundColor = WorkspaceTheme.paperNS
            pdf.delegate = self
            pdf.document = document
            pdf.autoScales = true
            pdfView = pdf
            addSubview(pdf)
        } else if let markdown = page.markdown ?? (page.pdf != nil ? "无法打开这份 PDF。" : nil) {
            let scroller = NSScrollView()
            scroller.hasVerticalScroller = false
            scroller.hasHorizontalScroller = false
            scroller.drawsBackground = false
            scroller.automaticallyAdjustsContentInsets = false

            // Build TextKit 1 stack with TightPillLayoutManager for crisp, glyph-tight highlights
            let storage = NSTextStorage()
            let manager = TightPillLayoutManager()
            storage.addLayoutManager(manager)
            let container = NSTextContainer(size: NSSize(width: 560, height: CGFloat.greatestFiniteMagnitude))
            container.widthTracksTextView = true
            container.lineFragmentPadding = 0
            manager.addTextContainer(container)

            let text = NSTextView(frame: .zero, textContainer: container)
            text.isEditable = page.editable
            text.isSelectable = true
            text.isRichText = false
            text.allowsUndo = true
            text.isAutomaticQuoteSubstitutionEnabled = false
            text.isAutomaticDashSubstitutionEnabled = false
            text.drawsBackground = false
            text.isHorizontallyResizable = false
            text.isVerticallyResizable = true
            text.minSize = NSSize(width: 0, height: 0)
            text.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            text.autoresizingMask = [.width]
            text.textContainerInset = NSSize(width: 32, height: 18)
            text.insertionPointColor = WorkspaceTheme.accentNS
            text.delegate = self
            text.linkTextAttributes = [
                .foregroundColor: WorkspaceTheme.accentNS,
                .cursor: NSCursor.pointingHand,
            ]
            if page.editable {
                storage.setAttributedString(NSAttributedString(string: markdown))
                WorkspaceMarkdown.applyLiveStyling(to: storage, activeRange: nil)
            } else {
                storage.setAttributedString(WorkspaceMarkdown.render(markdown, title: page.title))
            }
            scroller.documentView = text
            textScroll = scroller
            textView = text
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(recordScrollEnd),
                name: NSScrollView.didEndLiveScrollNotification,
                object: scroller
            )
            addSubview(scroller)
        } else {
            let indicator = NSProgressIndicator()
            indicator.style = .spinning
            indicator.controlSize = .small
            indicator.startAnimation(nil)
            spinner = indicator
            addSubview(indicator)
        }
        updateMeta(saveStatus: page.saveStatus, backlinkCount: page.backlinkCount)
        updateFocus()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func matchesContent(of other: ReaderPage) -> Bool {
        if page.id != other.id || page.title != other.title || page.pdf != other.pdf || page.editable != other.editable {
            return false
        }
        // If user is currently editing this live textView, compare lossless extracted raw Markdown!
        if page.editable, let storage = textView?.textStorage,
           WorkspaceMarkdown.extractRawMarkdown(from: storage) == other.markdown {
            return true
        }
        return page.markdown == other.markdown
    }

    func updateMeta(saveStatus: String?, backlinkCount: Int) {
        let wasStatusHidden = statusLabel.isHidden
        let wasBacklinksHidden = backlinksButton.isHidden
        if let saveStatus, !saveStatus.isEmpty {
            statusLabel.stringValue = saveStatus
            statusLabel.isHidden = false
        } else {
            statusLabel.isHidden = true
        }
        if backlinkCount > 0 {
            backlinksButton.title = "↗ \(backlinkCount)"
            backlinksButton.isHidden = false
        } else {
            backlinksButton.isHidden = true
        }
        if wasStatusHidden != statusLabel.isHidden || wasBacklinksHidden != backlinksButton.isHidden {
            needsLayout = true
        }
    }

    @objc private func closePage() { close?() }

    @objc private func toggleBacklinksPopover() {
        if let existing = backlinksPopover, existing.isShown {
            existing.close()
            return
        }
        guard let links = onBacklinks?(), !links.isEmpty else { return }
        let pop = NSPopover()
        pop.behavior = .transient
        pop.contentViewController = NSHostingController(rootView: BacklinksPopoverView(links: links) { [weak self, weak pop] id in
            pop?.close()
            self?.link?("lumio:" + id)
        })
        pop.show(relativeTo: backlinksButton.bounds, of: backlinksButton, preferredEdge: .maxY)
        backlinksPopover = pop
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTracking { removeTrackingArea(hoverTracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow], owner: self, userInfo: nil)
        addTrackingArea(area)
        hoverTracking = area
    }

    override func mouseExited(with event: NSEvent) {
        hoverTask?.cancel()
        hoverTarget = nil
        hoverPopover?.close()
    }

    override func mouseMoved(with event: NSEvent) {
        guard let text = textView, let manager = text.layoutManager, let container = text.textContainer else { return }
        let pt = text.convert(event.locationInWindow, from: nil)
        guard text.bounds.contains(pt) else { return }
        let adjusted = NSPoint(x: pt.x - text.textContainerOrigin.x, y: pt.y - text.textContainerOrigin.y)
        let glyphIndex = manager.glyphIndex(for: adjusted, in: container)
        let charIndex = manager.characterIndexForGlyph(at: glyphIndex)
        guard charIndex < text.textStorage?.length ?? 0,
              let rawLink = text.textStorage?.attribute(.link, at: charIndex, effectiveRange: nil) else {
            hoverTask?.cancel()
            hoverTarget = nil
            hoverPopover?.close()
            return
        }
        let target = (rawLink as? String) ?? (rawLink as? URL)?.absoluteString ?? ""
        guard !target.isEmpty, target != hoverTarget else { return }
        hoverTarget = target
        hoverTask?.cancel()
        let glyphRect = manager.boundingRect(forGlyphRange: NSRange(location: glyphIndex, length: 1), in: container)
        let anchorRect = NSRect(
            x: glyphRect.origin.x + text.textContainerOrigin.x,
            y: glyphRect.origin.y + text.textContainerOrigin.y,
            width: max(10, glyphRect.width),
            height: max(14, glyphRect.height)
        )
        hoverTask = Task { [weak self, weak text] in
            try? await Task.sleep(for: .milliseconds(340))
            guard let self, let text, !Task.isCancelled, self.hoverTarget == target else { return }
            guard let preview = await self.onPreviewLink?(target), !Task.isCancelled else { return }
            self.hoverPopover?.close()
            let pop = NSPopover()
            pop.behavior = .transient
            pop.contentViewController = NSHostingController(rootView: LinkHoverCardView(title: preview.title, snippet: preview.snippet))
            pop.show(relativeTo: anchorRect, of: text, preferredEdge: .maxY)
            self.hoverPopover = pop
        }
    }

    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); updateFocus() }

    private func updateFocus() {
        indicator.contentTintColor = focused ? WorkspaceTheme.accentNS : .tertiaryLabelColor
        title.textColor = focused ? .labelColor : .secondaryLabelColor
        focusBar.layer?.backgroundColor = focused ? WorkspaceTheme.accentNS.cgColor : NSColor.clear.cgColor
        headerDivider.layer?.backgroundColor = WorkspaceTheme.borderSubtleNS.cgColor
        layer?.backgroundColor = (focused ? WorkspaceTheme.paperNS : WorkspaceTheme.paperDimNS).cgColor
        layer?.borderColor = (focused ? WorkspaceTheme.borderFocusedNS : WorkspaceTheme.borderSubtleNS).cgColor
        dismiss.alphaValue = focused ? 0.85 : 0.42
    }

    override func layout() {
        super.layout()
        let w = bounds.width
        guard w > 0, bounds.height > Self.headerHeight else { return }
        focusBar.frame = NSRect(x: 0, y: 0, width: w, height: 2.5)
        headerDivider.frame = NSRect(x: 0, y: Self.headerHeight - 1, width: w, height: 1)
        indicator.frame = NSRect(x: 18, y: 14, width: 15, height: 16)
        dismiss.frame = NSRect(x: w - 34, y: 10, width: 24, height: 24)
        var rightEdge = w - 40
        if !backlinksButton.isHidden {
            backlinksButton.frame = NSRect(x: rightEdge - 42, y: 10, width: 42, height: 24)
            rightEdge -= 46
        }
        if !statusLabel.isHidden {
            statusLabel.frame = NSRect(x: rightEdge - 56, y: 14, width: 54, height: 16)
            rightEdge -= 60
        }
        title.frame = NSRect(x: 40, y: 12, width: max(0, rightEdge - 44), height: 20)

        let body = NSRect(x: 0, y: Self.headerHeight, width: w, height: bounds.height - Self.headerHeight)
        spinner?.frame = NSRect(x: w / 2 - 8, y: body.midY - 8, width: 16, height: 16)

        // Only re-layout inner document when the card's body size actually changed (or initial restore).
        // This completely eliminates scroll jitter and the focus-mode giant blank-space bug!
        let sizeChanged = abs(body.width - lastBodySize.width) > 0.5 || abs(body.height - lastBodySize.height) > 0.5
        if sizeChanged || restore != nil {
            lastBodySize = body.size
            if let scroll = textScroll, let text = textView,
               let manager = text.layoutManager, let container = text.textContainer {
                let savedY = restore ?? scroll.contentView.bounds.minY
                scroll.frame = body
                let insetX: CGFloat = w >= 660 ? 38 : 28
                text.textContainerInset = NSSize(width: insetX, height: 18)
                let contentW = max(120, scroll.contentSize.width)
                container.containerSize = NSSize(width: max(80, contentW - insetX * 2), height: CGFloat.greatestFiniteMagnitude)
                text.frame.size.width = contentW
                manager.ensureLayout(for: container)
                let contentH = ceil(manager.usedRect(for: container).height) + 44
                text.frame.size = NSSize(width: contentW, height: max(scroll.contentSize.height, contentH))
                let maxScrollY = max(0, text.frame.height - scroll.contentSize.height)
                scroll.contentView.scroll(to: NSPoint(x: 0, y: min(max(savedY, 0), maxScrollY)))
                scroll.reflectScrolledClipView(scroll.contentView)
                if page.editable { scheduleRichBlocks(maxWidth: max(240, contentW - insetX * 2)) }
            }
            if let pdf = pdfView {
                pdf.frame = body
                if let restore, restore > 0, let doc = pdf.document,
                   let page = doc.page(at: Int(min(Double(doc.pageCount - 1), restore))) { pdf.go(to: page) }
            }
            restore = nil
        }
    }

    @objc private func recordScrollEnd() {
        if let scroll = textScroll { record?(scroll.contentView.bounds.minY) }
        if let pdf = pdfView, let doc = pdf.document, let page = pdf.currentPage {
            record?(Double(doc.index(for: page)))
        }
    }

    func textDidChange(_ notification: Notification) {
        guard page.editable, !isStylingLive, let text = textView, let storage = text.textStorage else { return }
        isStylingLive = true
        let selected = text.selectedRange()
        let ns = storage.string as NSString
        lastActiveLine = ns.length > 0 ? ns.lineRange(for: NSRange(location: min(selected.location, ns.length), length: 0)) : nil
        WorkspaceMarkdown.applyLiveStyling(to: storage, activeRange: selected)
        text.setSelectedRange(selected)
        isStylingLive = false
        onEditBody?(WorkspaceMarkdown.extractRawMarkdown(from: storage))
    }

    func textViewDidChangeSelection(_ notification: Notification) {
        guard page.editable, !isStylingLive, let text = textView, let storage = text.textStorage else { return }
        let selected = text.selectedRange()
        let active: NSRange? = (window?.firstResponder === text && storage.length > 0) ? selected : nil
        guard active != lastSelection else { return }
        lastSelection = active
        let ns = storage.string as NSString
        let currentLine: NSRange? = active.map { ns.lineRange(for: NSRange(location: min($0.location, ns.length), length: 0)) }
        let lineChanged = currentLine != lastActiveLine
        lastActiveLine = currentLine
        isStylingLive = true
        WorkspaceMarkdown.applyLiveStyling(to: storage, activeRange: active)
        text.setSelectedRange(selected)
        isStylingLive = false
        if lineChanged, let container = text.textContainer {
            scheduleRichBlocks(maxWidth: max(240, container.containerSize.width))
        }
    }

    /// Click any rendered table or KaTeX formula attachment to expand it inline into raw Markdown for editing.
    func textView(_ textView: NSTextView, clickedOn cell: NSTextAttachmentCellProtocol, in cellFrame: NSRect, at charIndex: Int) {
        guard page.editable, let storage = textView.textStorage, charIndex < storage.length,
              let attachment = storage.attribute(.attachment, at: charIndex, effectiveRange: nil) as? RawSourceAttachment else { return }
        isStylingLive = true
        let range = NSRange(location: charIndex, length: 1)
        storage.replaceCharacters(in: range, with: attachment.rawMarkdown)
        let newCursor = NSRange(location: charIndex, length: 0)
        let ns = storage.string as NSString
        lastActiveLine = ns.lineRange(for: newCursor)
        WorkspaceMarkdown.applyLiveStyling(to: storage, activeRange: newCursor)
        textView.setSelectedRange(newCursor)
        window?.makeFirstResponder(textView)
        isStylingLive = false
    }

    private static let tableBlockRegex = try! NSRegularExpression(pattern: #"(?m)^\|.+\|[ \t]*\n\|[\s:\-\|]+\|[ \t]*(?:\n\|.+\|[ \t]*)*"#)
    private static let blockMathRegex = try! NSRegularExpression(pattern: #"\$\$([\s\S]+?)\$\$"#)
    private static let inlineMathRegex = try! NSRegularExpression(pattern: #"(?<!\$|\\)\$([^\$\n]+?)\$(?!\$)"#)

    private func scheduleRichBlocks(maxWidth: CGFloat) {
        richRenderTask?.cancel()
        guard page.editable, let text = textView, let storage = text.textStorage else { return }

        // 1. Synchronously render inactive Markdown tables into crisp Retina CoreGraphics table attachments
        let activeLine = lastActiveLine
        let currentStr = storage.string
        let ns = currentStr as NSString
        let tableMatches = Self.tableBlockRegex.matches(in: currentStr, range: NSRange(location: 0, length: ns.length))
        if !tableMatches.isEmpty {
            isStylingLive = true
            let savedSelection = text.selectedRange()
            var selectionDelta = 0
            for match in tableMatches.reversed() {
                if let activeLine, NSIntersectionRange(activeLine, match.range).length > 0 { continue }
                let raw = ns.substring(with: match.range)
                if let img = TableImageRenderer.render(block: raw, maxWidth: maxWidth, appearance: effectiveAppearance) {
                    let attachment = RawSourceAttachment(rawMarkdown: raw, kind: .table, image: img)
                    let attr = NSMutableAttributedString(attachment: attachment)
                    let para = NSMutableParagraphStyle()
                    para.paragraphSpacingBefore = 8
                    para.paragraphSpacing = 12
                    attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
                    storage.replaceCharacters(in: match.range, with: attr)
                    if match.range.location < savedSelection.location {
                        selectionDelta += 1 - match.range.length
                    }
                }
            }
            let clampedLoc = max(0, min(storage.length, savedSelection.location + selectionDelta))
            text.setSelectedRange(NSRange(location: clampedLoc, length: 0))
            isStylingLive = false
        }

        // 2. Asynchronously render inactive $$...$$ and $...$ formulas via offline bundled KaTeX
        let isDark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let snapshot = storage.string
        let snapNS = snapshot as NSString
        var mathSpecs: [(raw: String, latex: String, display: Bool)] = []
        for m in Self.blockMathRegex.matches(in: snapshot, range: NSRange(location: 0, length: snapNS.length)) {
            if let activeLine, NSIntersectionRange(activeLine, m.range).length > 0 { continue }
            mathSpecs.append((snapNS.substring(with: m.range), snapNS.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines), true))
        }
        for m in Self.inlineMathRegex.matches(in: snapshot, range: NSRange(location: 0, length: snapNS.length)) {
            if let activeLine, NSIntersectionRange(activeLine, m.range).length > 0 { continue }
            mathSpecs.append((snapNS.substring(with: m.range), snapNS.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines), false))
        }
        guard !mathSpecs.isEmpty else { return }

        richRenderTask = Task { [weak self] in
            var rendered: [(raw: String, display: Bool, image: NSImage)] = []
            for spec in mathSpecs {
                guard !Task.isCancelled else { return }
                if let img = await MathImageRenderer.shared.render(latex: spec.latex, display: spec.display, isDark: isDark, maxWidth: maxWidth) {
                    rendered.append((spec.raw, spec.display, img))
                }
            }
            guard !Task.isCancelled, let self, let text = self.textView, let storage = text.textStorage, !rendered.isEmpty else { return }
            self.isStylingLive = true
            let savedSelection = text.selectedRange()
            let curActive = self.lastActiveLine
            for item in rendered {
                let current = storage.string as NSString
                let range = current.range(of: item.raw)
                guard range.location != NSNotFound else { continue }
                if let curActive, NSIntersectionRange(curActive, range).length > 0 { continue }
                let baseline: CGFloat = item.display ? 0 : -4
                let attachment = RawSourceAttachment(rawMarkdown: item.raw, kind: .math(display: item.display), image: item.image, baselineOffset: baseline)
                let attr = NSMutableAttributedString(attachment: attachment)
                if item.display {
                    let para = NSMutableParagraphStyle()
                    para.alignment = .center
                    para.paragraphSpacingBefore = 8
                    para.paragraphSpacing = 10
                    attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
                }
                storage.replaceCharacters(in: range, with: attr)
            }
            let clampedLoc = max(0, min(storage.length, savedSelection.location))
            text.setSelectedRange(NSRange(location: clampedLoc, length: 0))
            self.isStylingLive = false
        }
    }

    func textView(_ textView: NSTextView, clickedOnLink value: Any, at index: Int) -> Bool {
        hoverPopover?.close()
        if let target = value as? String { link?(target) }
        if let url = value as? URL, WorkspaceMarkdown.safeTarget(url.absoluteString) { link?(url.absoluteString) }
        return true
    }

    func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
        if WorkspaceMarkdown.safeTarget(url.absoluteString) { link?(url.absoluteString) }
    }
}

private struct LinkHoverCardView: View {
    let title: String
    let snippet: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "doc.text")
                    .font(.system(size: 11))
                    .foregroundStyle(WorkspaceTheme.accent)
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .lineLimit(1)
            }
            if !snippet.isEmpty {
                Text(snippet)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .lineLimit(4)
            }
            Text("单击在旁边打开")
                .font(.system(size: 10.5))
                .foregroundStyle(.tertiary)
        }
        .padding(12)
        .frame(width: 280, alignment: .leading)
    }
}

private struct BacklinksPopoverView: View {
    let links: WorkNoteLinks
    let onOpen: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("反向链接 (\(links.allIncoming.count))")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.secondary)
                .padding(.bottom, 2)
            ForEach(links.allIncoming) { link in
                Button {
                    if link.kind != "task" { onOpen(link.id) }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: link.kind == "task" ? "checklist" : (link.kind == "ai-note" ? "sparkles" : "doc.text"))
                            .font(.system(size: 11))
                            .foregroundStyle(link.kind == "task" ? WorkspaceTheme.approval : WorkspaceTheme.accent)
                        Text(link.title)
                            .font(.system(size: 12.5))
                            .lineLimit(1)
                        Spacer()
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(12)
        .frame(width: 260, alignment: .leading)
    }
}
