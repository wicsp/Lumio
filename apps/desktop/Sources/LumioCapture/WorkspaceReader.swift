import AppKit
import PDFKit
import SwiftUI
import WebKit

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
    var onAskLumio: ((String, String) -> Void)? = nil
    var onWikiSearch: ((String) async -> [String])? = nil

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
        // Route horizontal swipes to the desk strip, vertical scroll over body to WKWebView/PDFView natively.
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
                card.onAskLumio = { [weak self] quote in self?.input?.onAskLumio?(page.id, quote) }
                card.onWikiSearch = { [weak self] query in await self?.input?.onWikiSearch?(query) ?? [] }
                row.addSubview(card)
                return card
            }
            remaining.forEach { $0.removeFromSuperview() }
            lastSize = .zero
        } else {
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

    override func scrollWheel(with event: NSEvent) {}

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
            return false
        }
        if let step = gesture.step(delta: dy * factor, at: event.timestamp, begins: event.phase.contains(.began),
                                   momentum: !event.momentumPhase.isEmpty) {
            input?.switchDesk(step)
        }
        return true
    }

    /// Free, stepless horizontal glide across papers on the desk.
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

/// Weak wrapper so WKUserContentController never retains Paper.
private final class WeakScriptBridge: NSObject, WKScriptMessageHandler {
    weak var owner: Paper?
    init(_ owner: Paper) { self.owner = owner }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        owner?.handleWebMessage(message.body)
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
    private var webEditor: WKWebView?
    private var textScroll: NSScrollView?
    private var pdfView: PDFView?
    private var spinner: NSProgressIndicator?
    private var restore: Double?
    private var lastBodySize: NSSize = .zero
    private var lastKnownMarkdown: String?
    private var hoverTask: Task<Void, Never>?
    private var hoverPopover: NSPopover?
    private var backlinksPopover: NSPopover?
    var close: (() -> Void)?
    var link: ((String) -> Void)?
    var record: ((Double) -> Void)?
    var onEditBody: ((String) -> Void)?
    var onPreviewLink: ((String) async -> (title: String, snippet: String)?)?
    var onBacklinks: (() -> WorkNoteLinks?)?
    var onAskLumio: ((String) -> Void)?
    var onWikiSearch: ((String) async -> [String])?
    var focused = false { didSet { if focused != oldValue { updateFocus() } } }

    private static var bundledEditorURL: URL? {
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("paper-editor"),
              FileManager.default.fileExists(atPath: dir.appendingPathComponent("index.html").path) else {
            return nil
        }
        return dir.appendingPathComponent("index.html")
    }

    init(page: ReaderPage, initial: Double) {
        self.page = page
        self.lastKnownMarkdown = page.markdown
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
            if let editorHTML = Self.bundledEditorURL {
                // Production app bundle: CodeMirror 6 Live Preview + KaTeX + real HTML Tables in local WKWebView
                let config = WKWebViewConfiguration()
                config.userContentController.add(WeakScriptBridge(self), name: "lumio")
                let web = WKWebView(frame: .zero, configuration: config)
                web.setValue(false, forKey: "drawsBackground")
                web.loadFileURL(editorHTML, allowingReadAccessTo: editorHTML.deletingLastPathComponent())
                webEditor = web
                addSubview(web)
            } else {
                // Headless test fallback (no app bundle): clean plain read-only NSTextView
                let scroller = NSScrollView()
                scroller.hasVerticalScroller = false
                scroller.hasHorizontalScroller = false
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
                text.textContainerInset = NSSize(width: 32, height: 18)
                text.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
                text.delegate = self
                text.linkTextAttributes = [.foregroundColor: WorkspaceTheme.accentNS]
                text.textStorage?.setAttributedString(WorkspaceMarkdown.render(markdown, title: page.title))
                scroller.documentView = text
                textScroll = scroller
                NotificationCenter.default.addObserver(
                    self,
                    selector: #selector(recordScrollEnd),
                    name: NSScrollView.didEndLiveScrollNotification,
                    object: scroller
                )
                addSubview(scroller)
            }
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

    deinit {
        webEditor?.configuration.userContentController.removeScriptMessageHandler(forName: "lumio")
    }

    func matchesContent(of other: ReaderPage) -> Bool {
        if page.id != other.id || page.title != other.title || page.pdf != other.pdf || page.editable != other.editable {
            return false
        }
        return lastKnownMarkdown == other.markdown || page.markdown == other.markdown
    }

    func handleWebMessage(_ raw: Any) {
        guard let dict = raw as? [String: Any], let type = dict["type"] as? String else { return }
        switch type {
        case "ready":
            pushDocumentToEditor()
        case "edit":
            if let body = dict["body"] as? String {
                lastKnownMarkdown = body
                onEditBody?(body)
            }
        case "scroll":
            if let y = dict["y"] as? Double {
                record?(y)
            }
        case "openLink":
            hoverTask?.cancel()
            hoverPopover?.close()
            if let target = dict["target"] as? String {
                link?(target)
            }
        case "hoverLink":
            guard let target = dict["target"] as? String,
                  let web = webEditor,
                  let x = dict["x"] as? Double,
                  let y = dict["y"] as? Double else { return }
            let w = (dict["w"] as? Double) ?? 20
            let h = (dict["h"] as? Double) ?? 16
            let anchor = NSRect(x: x, y: max(0, y - h), width: max(12, w), height: max(14, h))
            hoverTask?.cancel()
            hoverTask = Task { [weak self, weak web] in
                try? await Task.sleep(for: .milliseconds(320))
                guard let self, let web, !Task.isCancelled else { return }
                guard let preview = await self.onPreviewLink?(target), !Task.isCancelled else { return }
                self.hoverPopover?.close()
                let pop = NSPopover()
                pop.behavior = .transient
                pop.contentViewController = NSHostingController(rootView: LinkHoverCardView(title: preview.title, snippet: preview.snippet))
                pop.show(relativeTo: anchor, of: web, preferredEdge: .maxY)
                self.hoverPopover = pop
            }
        case "hoverEnd":
            hoverTask?.cancel()
            hoverPopover?.close()
        case "askLumio":
            if let quote = dict["quote"] as? String {
                onAskLumio?(quote)
            }
        case "wikiSearch":
            guard let reqId = dict["reqId"] as? Int,
                  let query = dict["query"] as? String else { return }
            Task { [weak self] in
                let titles = (await self?.onWikiSearch?(query)) ?? []
                guard let self, let web = self.webEditor,
                      let data = try? JSONEncoder().encode(titles),
                      let json = String(data: data, encoding: .utf8) else { return }
                _ = try? await web.evaluateJavaScript("window.lumioEditor && window.lumioEditor.resolveWikiSearch(\(reqId), \(json));")
            }
        case "copy":
            if let text = dict["text"] as? String {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
            }
        default:
            break
        }
    }

    private func pushDocumentToEditor() {
        guard let web = webEditor, let markdown = lastKnownMarkdown ?? page.markdown else { return }
        struct Payload: Encodable {
            let id: String
            let text: String
            let editable: Bool
            let scrollY: Double
        }
        let payload = Payload(id: page.id, text: markdown, editable: page.editable, scrollY: restore ?? 0)
        restore = nil
        guard let data = try? JSONEncoder().encode(payload),
              let json = String(data: data, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.lumioEditor && window.lumioEditor.load(\(json));", completionHandler: nil)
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

        if let web = webEditor {
            web.frame = body
            return
        }

        let sizeChanged = abs(body.width - lastBodySize.width) > 0.5 || abs(body.height - lastBodySize.height) > 0.5
        if sizeChanged || restore != nil {
            lastBodySize = body.size
            if let scroll = textScroll, let text = scroll.documentView as? NSTextView,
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

    func textView(_ textView: NSTextView, clickedOnLink value: Any, at index: Int) -> Bool {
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
