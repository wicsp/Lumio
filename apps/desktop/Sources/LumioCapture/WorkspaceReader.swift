import AppKit
import PDFKit
import SwiftUI

struct ReaderPage: Identifiable, Equatable {
    let id: String
    let title: String
    let markdown: String?
    let pdf: Data?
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
    var pinToDiscussion: ((String) -> Void)? = nil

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
    // Keep the previous desk's rendered views for immediate back-and-forth comparisons.
    // A different document revision always gets a new view.
    private var previous: (desk: String, cards: [Paper])?
    private var input: WorkspaceReader?
    private var monitor: Any?
    private var gesture = DeskGesture()
    private var snap: DispatchWorkItem?
    private var horizontal: Bool?
    private var pageIndex = 0.0
    private var strideWidth: CGFloat = 1
    private var lastSize = NSSize.zero
    private var needsReveal = false
    private var gap: CGFloat { 16 }

    override init(frame: NSRect) {
        super.init(frame: frame)
        drawsBackground = false
        hasHorizontalScroller = false
        hasVerticalScroller = false
        horizontalScrollElasticity = .none
        verticalScrollElasticity = .none
        documentView = row
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        guard window != nil else { snap?.cancel(); return }
        // PDFKit's internal scroll view consumes both axes. Route only events over this reader.
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .leftMouseDown]) { [weak self] event in
            guard let self, let window, event.window === window, !isHiddenOrHasHiddenAncestor,
                  visibleRect.contains(convert(event.locationInWindow, from: nil)) else { return event }
            let point = row.convert(event.locationInWindow, from: nil)
            let card = cards.first { $0.frame.contains(point) }
            if event.type == .leftMouseDown {
                if let card { focus(card); card.trackUserScroll() }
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
        let changedPages = changedDesk || input?.pages != next.pages
        let changedFocus = changedDesk || input?.selectedID != next.selectedID
        let oldDesk = input?.deskID
        input = next
        if changedDesk {
            snap?.cancel()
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
                if let index = remaining.firstIndex(where: { $0.page == page }) {
                    let reused = remaining.remove(at: index)
                    if reused.superview !== row { row.addSubview(reused) }
                    return reused
                }
                let key = "\(next.deskID)/\(page.id)/\(page.pdf == nil ? "y" : "pdf")"
                let card = Paper(page: page, initial: next.positions[key] ?? 0)
                card.close = { [weak self] in self?.input?.close(page.id) }
                card.link = { [weak self] value in self?.input?.openLink(value) }
                card.pin = { [weak self] in self?.input?.pinToDiscussion?(page.id) }
                card.record = { [weak self] y in self?.record(y, key: key) }
                row.addSubview(card)
                return card
            }
            remaining.forEach { $0.removeFromSuperview() }
            lastSize = .zero
        }
        if changedFocus || changedPages {
            for card in cards { card.focused = card.page.id == next.selectedID }
            needsReveal = changedFocus || !changedDesk && changedPages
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
            let width = cards.count == 1 ? min(size.width, 820)
                : (size.width >= 900 ? (size.width - gap) / 2 : size.width)
            strideWidth = width + gap
            let left = cards.count == 1 ? (size.width - width) / 2 : 0
            row.frame.size = NSSize(width: max(size.width, strideWidth * CGFloat(cards.count) - gap), height: size.height)
            for (index, card) in cards.enumerated() {
                card.frame = NSRect(x: left + CGFloat(index) * strideWidth, y: 0, width: width, height: size.height)
            }
            move(to: pageIndex)
            needsReveal = true
        }
        if needsReveal {
            needsReveal = false
            if let card = cards.first(where: { $0.page.id == input.selectedID }) {
                if card.frame.minX < contentView.bounds.minX - 1 {
                    move(to: card.frame.minX / strideWidth)
                } else if card.frame.maxX > contentView.bounds.maxX + 1 {
                    move(to: (card.frame.maxX - size.width) / strideWidth)
                }
            }
        }
    }

    private func move(to index: CGFloat) {
        let x = max(0, min(index * strideWidth, row.frame.width - contentSize.width))
        pageIndex = x / strideWidth
        contentView.scroll(to: NSPoint(x: x, y: 0))
        reflectScrolledClipView(contentView)
    }

    override func scrollWheel(with event: NSEvent) {
        // Nested scroll views can forward unused vertical deltas at their edges.
        // Switching desks is exclusively handled at the original event location.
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
        if let card, y >= Paper.headerHeight {
            if dy != 0 {
                focus(card)
                card.trackUserScroll()
            }
            return false
        }
        if let step = gesture.step(delta: dy * factor, at: event.timestamp, begins: event.phase.contains(.began),
                                   momentum: !event.momentumPhase.isEmpty) {
            input?.switchDesk(step)
        }
        return true
    }

    func slide(_ dx: CGFloat) {
        guard row.frame.width - contentSize.width > 1, let input else { return }
        move(to: pageIndex + dx / strideWidth)
        snap?.cancel()
        let desk = input.deskID
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.input?.deskID == desk else { return }
            let destination = pageIndex.rounded()
            if window != nil && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                pageIndex = destination
                NSAnimationContext.runAnimationGroup { animation in
                    animation.duration = 0.16
                    animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    self.contentView.animator().setBoundsOrigin(NSPoint(x: destination * self.strideWidth, y: 0))
                }
            } else {
                move(to: destination)
            }
            record(pageIndex, key: "\(desk)/x")
            let viewport = NSRect(x: pageIndex * strideWidth, y: 0, width: contentSize.width, height: contentSize.height)
            let visible = cards.filter { viewport.intersection($0.frame).width > $0.frame.width * 0.5 }
            if !visible.contains(where: { $0.page.id == self.input?.selectedID }),
               let card = dx > 0 ? visible.last : visible.first { focus(card) }
        }
        snap = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.13, execute: work)
    }
}

private final class Paper: TopDown, NSTextViewDelegate, PDFViewDelegate {
    static let headerHeight: CGFloat = 44
    let page: ReaderPage
    private let focusBar = NSView()
    private let headerDivider = NSView()
    private let title = NSTextField(labelWithString: "")
    private let pinButton = NSButton(image: NSImage(systemSymbolName: "quote.bubble", accessibilityDescription: "引用到讨论")!, target: nil, action: nil)
    private let dismiss = NSButton(image: NSImage(systemSymbolName: "xmark", accessibilityDescription: "关闭笔记")!, target: nil, action: nil)
    private let indicator = NSImageView()
    private var textScroll: NSScrollView?
    private var pdfView: PDFView?
    private var spinner: NSProgressIndicator?
    private var restore: Double?
    private var pendingPosition: DispatchWorkItem?
    var close: (() -> Void)?
    var pin: (() -> Void)?
    var link: ((String) -> Void)?
    var record: ((Double) -> Void)?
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

        pinButton.target = self
        pinButton.action = #selector(pinPage)
        pinButton.isBordered = false
        pinButton.contentTintColor = .secondaryLabelColor
        pinButton.toolTip = "引用到右侧讨论"
        addSubview(pinButton)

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
            scroller.hasVerticalScroller = true
            scroller.drawsBackground = false
            scroller.automaticallyAdjustsContentInsets = false
            let text = NSTextView(usingTextLayoutManager: false)
            text.isEditable = false
            text.isSelectable = true
            text.drawsBackground = false
            text.isHorizontallyResizable = false
            text.isVerticallyResizable = true
            text.textContainer?.widthTracksTextView = true
            text.textContainer?.lineFragmentPadding = 0
            text.textContainerInset = NSSize(width: 34, height: 18)
            text.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            text.delegate = self
            text.linkTextAttributes = [
                .foregroundColor: WorkspaceTheme.accentNS,
                .backgroundColor: WorkspaceTheme.accentSoftNS,
            ]
            text.textStorage?.setAttributedString(WorkspaceMarkdown.render(markdown, title: page.title))
            scroller.documentView = text
            textScroll = scroller
            NotificationCenter.default.addObserver(self, selector: #selector(trackUserScroll),
                name: NSScrollView.didEndLiveScrollNotification, object: scroller)
            addSubview(scroller)
        } else {
            let indicator = NSProgressIndicator()
            indicator.style = .spinning
            indicator.controlSize = .small
            indicator.startAnimation(nil)
            spinner = indicator
            addSubview(indicator)
        }
        updateFocus()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    @objc private func closePage() { close?() }
    @objc private func pinPage() { pin?() }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); updateFocus() }

    private func updateFocus() {
        indicator.contentTintColor = focused ? WorkspaceTheme.accentNS : .tertiaryLabelColor
        title.textColor = focused ? .labelColor : .secondaryLabelColor
        focusBar.layer?.backgroundColor = focused ? WorkspaceTheme.accentNS.cgColor : NSColor.clear.cgColor
        headerDivider.layer?.backgroundColor = WorkspaceTheme.borderSubtleNS.cgColor
        layer?.backgroundColor = (focused ? WorkspaceTheme.paperNS : WorkspaceTheme.paperDimNS).cgColor
        layer?.borderColor = (focused ? WorkspaceTheme.borderFocusedNS : WorkspaceTheme.borderSubtleNS).cgColor
        pinButton.alphaValue = focused ? 0.85 : 0.45
        dismiss.alphaValue = focused ? 0.85 : 0.45
    }

    override func layout() {
        super.layout()
        let w = bounds.width
        guard w > 0, bounds.height > Self.headerHeight else { return }
        focusBar.frame = NSRect(x: 0, y: 0, width: w, height: 2.5)
        headerDivider.frame = NSRect(x: 0, y: Self.headerHeight - 1, width: w, height: 1)
        indicator.frame = NSRect(x: 18, y: 14, width: 15, height: 16)
        title.frame = NSRect(x: 40, y: 12, width: max(0, w - 112), height: 20)
        pinButton.frame = NSRect(x: w - 66, y: 10, width: 24, height: 24)
        dismiss.frame = NSRect(x: w - 36, y: 10, width: 24, height: 24)
        let body = NSRect(x: 0, y: Self.headerHeight, width: w, height: bounds.height - Self.headerHeight)
        spinner?.frame = NSRect(x: w / 2 - 8, y: body.midY - 8, width: 16, height: 16)
        if let scroll = textScroll, let text = scroll.documentView as? NSTextView,
           let manager = text.layoutManager, let container = text.textContainer {
            let y = restore ?? scroll.contentView.bounds.minY
            scroll.frame = body
            let insetX: CGFloat = w >= 660 ? 40 : 28
            if text.textContainerInset.width != insetX {
                text.textContainerInset = NSSize(width: insetX, height: 18)
            }
            let width = scroll.contentSize.width
            text.frame.size.width = width
            manager.ensureLayout(for: container)
            let height = max(scroll.contentSize.height, ceil(manager.usedRect(for: container).height) + 48)
            text.frame.size = NSSize(width: width, height: height)
            scroll.contentView.scroll(to: NSPoint(x: 0, y: min(max(y, 0), max(0, height - scroll.contentSize.height))))
            scroll.reflectScrolledClipView(scroll.contentView)
        }
        if let pdf = pdfView {
            pdf.frame = body
            if let restore, restore > 0, let doc = pdf.document,
               let page = doc.page(at: Int(min(Double(doc.pageCount - 1), restore))) { pdf.go(to: page) }
        }
        restore = nil
    }

    @objc func trackUserScroll() {
        pendingPosition?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, superview != nil else { return }
            if let scroll = textScroll { record?(scroll.contentView.bounds.minY) }
            if let pdf = pdfView, let doc = pdf.document, let page = pdf.currentPage {
                record?(Double(doc.index(for: page)))
            }
        }
        pendingPosition = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: work)
    }

    func textView(_ textView: NSTextView, clickedOnLink value: Any, at index: Int) -> Bool {
        if let target = value as? String { link?(target) }
        if let url = value as? URL, WorkspaceMarkdown.safeTarget(url.absoluteString) { link?(url.absoluteString) }
        return true
    }

    func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
        if WorkspaceMarkdown.safeTarget(url.absoluteString) { link?(url.absoluteString) }
    }
}
