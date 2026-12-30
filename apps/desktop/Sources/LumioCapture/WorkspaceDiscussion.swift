import AppKit
import SwiftUI
import WebKit

struct DiscussionLine: Identifiable, Equatable {
    let id: String
    let label: String
    let text: String
    let mine: Bool
    var deskID: String? = nil
    var deskTitle: String? = nil
    var badge: String? = nil
    var isStreaming: Bool = false
    var isError: Bool = false
}

extension WorkspaceModel {
    var lines: [DiscussionLine] {
        var rows: [DiscussionLine] = []
        var seen = Set<String>()
        let titles = Dictionary(desks.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
        let answered = Set(messages.filter { $0.role == "assistant" }.map(\.requestID))
        for message in messages {
            let mine = message.role == "user"
            let deskTitle = message.desk.flatMap { titles[$0] }
            let header = mine ? deskTitle.map { "你   ·   " + $0 } ?? "你" : "Lumio"
            rows.append(DiscussionLine(
                id: message.id,
                label: header,
                text: message.content,
                mine: mine,
                deskID: message.desk,
                deskTitle: deskTitle
            ))
            seen.insert(message.requestID)
            guard mine else { continue }
            if message.status == "running" && !answered.contains(message.requestID) {
                rows.append(streamLine(message.requestID))
            } else if ["cancelled", "failed", "unknown"].contains(message.status) {
                rows.append(DiscussionLine(
                    id: "ended-" + message.requestID,
                    label: "Lumio",
                    text: message.status == "cancelled" ? "已停止" : "这次回复未完成，请先核对执行结果。",
                    mine: false,
                    badge: message.status == "cancelled" ? "已停止" : "需核对",
                    isError: message.status != "cancelled"
                ))
            }
        }
        for input in session.outbox where !seen.contains(input.requestID) {
            let submitted = session.submitted.contains(input.requestID)
            let state = submitted ? "已接收" : "保存在本机"
            let deskTitle = titles[input.desk]
            rows.append(DiscussionLine(
                id: input.requestID,
                label: "你   ·   " + state,
                text: input.message,
                mine: true,
                deskID: input.desk,
                deskTitle: deskTitle,
                badge: state
            ))
            if sending == input.requestID { rows.append(streamLine(input.requestID)) }
        }
        return rows
    }

    private func streamLine(_ id: String) -> DiscussionLine {
        let activeText = sending == id && !partial.isEmpty ? partial : "正在思考与整理…"
        return DiscussionLine(
            id: "flow-" + id,
            label: "Lumio",
            text: activeText,
            mine: false,
            isStreaming: true
        )
    }
}

/// Preserved continuous text log view for compact/testable scroll-anchor rendering.
struct DiscussionLog: NSViewRepresentable {
    let lines: [DiscussionLine]
    let link: (String) -> Void

    class Coordinator: NSObject, NSTextViewDelegate {
        var openLink: ((String) -> Void)?
        var rows: [DiscussionLine] = []
        var cache = [String: NSAttributedString]()
        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            if let value = link as? String { openLink?(value) }
            else if let url = link as? URL { openLink?(url.absoluteString) }
            return true
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        let text = scroll.documentView as! NSTextView
        scroll.drawsBackground = false
        text.drawsBackground = false
        text.isEditable = false
        text.isSelectable = true
        text.delegate = context.coordinator
        text.textContainerInset = NSSize(width: 17, height: 18)
        text.linkTextAttributes = [.foregroundColor: WorkspaceTheme.accentNS, .backgroundColor: WorkspaceTheme.accentSoftNS]
        text.setAccessibilityLabel("全局讨论")
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        let c = context.coordinator
        c.openLink = link
        guard lines != c.rows, let text = scroll.documentView as? NSTextView, let storage = text.textStorage else { return }
        let old = c.rows
        let offset = scroll.contentView.bounds
        let oldHeight = text.frame.height
        let following = old.isEmpty || oldHeight - offset.maxY < 4
        let prepended = old.first.map { lines.first != $0 && lines.contains($0) } ?? false
        let unchanged = zip(old, lines).prefix(while: { $0 == $1 }).count
        let start = old.prefix(unchanged).reduce(0) { $0 + (c.cache[$1.id]?.length ?? 0) }
        let selected = text.selectedRange()
        storage.beginEditing()
        storage.deleteCharacters(in: NSRange(location: start, length: storage.length - start))
        for row in lines.dropFirst(unchanged) {
            let header = NSMutableAttributedString(string: row.label + "\n\n", attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: row.mine ? NSColor.secondaryLabelColor : WorkspaceTheme.accentNS,
            ])
            header.append(WorkspaceMarkdown.render(row.text, compact: true))
            header.append(NSAttributedString(string: "\n\n"))
            storage.append(header)
            c.cache[row.id] = header
        }
        storage.endEditing()
        let keys = Set(lines.map(\.id))
        c.cache = c.cache.filter { keys.contains($0.key) }
        c.rows = lines
        if selected.length > 0, NSMaxRange(selected) <= start { text.setSelectedRange(selected) }
        if let container = text.textContainer { text.layoutManager?.ensureLayout(for: container) }
        let y = prepended ? offset.minY + text.frame.height - oldHeight :
            (following ? text.frame.height - offset.height : offset.minY)
        if following || prepended {
            scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, y)))
        } else if scroll.contentView.bounds.origin != offset.origin {
            let last = max(0, text.frame.height - scroll.contentView.bounds.height)
            scroll.contentView.setBoundsOrigin(NSPoint(x: 0, y: min(last, max(0, offset.minY))))
        }
        scroll.reflectScrolledClipView(scroll.contentView)
        if old.isEmpty {
            let initial = scroll.contentView.bounds.origin
            DispatchQueue.main.async { [weak scroll, weak text] in
                guard let scroll, let text, scroll.contentView.bounds.origin == initial else { return }
                scroll.layoutSubtreeIfNeeded()
                let bottom = max(0, text.frame.height - scroll.contentView.bounds.height)
                scroll.contentView.scroll(to: NSPoint(x: 0, y: bottom))
                scroll.reflectScrolledClipView(scroll.contentView)
            }
        }
    }
}

/// Intrinsic-height selectable Markdown text block backed by NSTextView for reliable links & selection.
private struct MarkdownTextBlock: NSViewRepresentable {
    let text: String
    let openLink: (String) -> Void

    final class TextView: NSTextView {
        override var intrinsicContentSize: NSSize {
            guard let manager = layoutManager, let container = textContainer else { return super.intrinsicContentSize }
            manager.ensureLayout(for: container)
            let used = manager.usedRect(for: container)
            return NSSize(width: NSView.noIntrinsicMetric, height: ceil(used.height))
        }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var openLink: ((String) -> Void)?
        var lastText: String?

        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            if let value = link as? String { openLink?(value) }
            else if let url = link as? URL { openLink?(url.absoluteString) }
            return true
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> TextView {
        let view = TextView(usingTextLayoutManager: false)
        view.isEditable = false
        view.isSelectable = true
        view.drawsBackground = false
        view.isHorizontallyResizable = false
        view.isVerticallyResizable = false
        view.textContainer?.widthTracksTextView = true
        view.textContainer?.lineFragmentPadding = 0
        view.textContainerInset = .zero
        view.delegate = context.coordinator
        view.linkTextAttributes = [
            .foregroundColor: WorkspaceTheme.accentNS,
            .backgroundColor: WorkspaceTheme.accentSoftNS,
        ]
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.required, for: .vertical)
        return view
    }

    func updateNSView(_ view: TextView, context: Context) {
        context.coordinator.openLink = openLink
        if context.coordinator.lastText != text {
            context.coordinator.lastText = text
            view.textStorage?.setAttributedString(WorkspaceMarkdown.render(text, compact: true))
            view.invalidateIntrinsicContentSize()
        }
    }
}

private struct DiscussionTurnCard: View {
    let line: DiscussionLine
    let onOpenLink: (String) -> Void
    let onVisitDesk: (String) -> Void

    var body: some View {
        if line.mine {
            userTurn
        } else if line.isError || line.badge == "已停止" {
            statusTurn
        } else {
            assistantTurn
        }
    }

    private var userTurn: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text("你")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.secondary)

                if let deskTitle = line.deskTitle, let deskID = line.deskID {
                    Button { onVisitDesk(deskID) } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "rectangle.stack")
                                .font(.system(size: 9))
                            Text(deskTitle)
                                .lineLimit(1)
                        }
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(WorkspaceTheme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WorkspaceTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .help("切换到「\(deskTitle)」书桌")
                }

                Spacer(minLength: 4)

                if let badge = line.badge {
                    Text(badge)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(badge == "已接收" ? WorkspaceTheme.accent : WorkspaceTheme.approval)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            (badge == "已接收" ? WorkspaceTheme.accentSoft : WorkspaceTheme.approval.opacity(0.14)),
                            in: Capsule()
                        )
                }
            }

            MarkdownTextBlock(text: line.text, openLink: onOpenLink)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            WorkspaceTheme.userTurn,
            in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous)
                .stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75)
        )
    }

    private var assistantTurn: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Image(systemName: "sun.horizon.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(WorkspaceTheme.accent)
                Text("Lumio")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(WorkspaceTheme.accent)
                if line.isStreaming {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.75)
                }
                Spacer()
            }

            MarkdownTextBlock(text: line.text, openLink: onOpenLink)
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var statusTurn: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: line.isError ? "exclamationmark.triangle.fill" : "stop.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(line.isError ? WorkspaceTheme.approval : .secondary)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                if let badge = line.badge {
                    Text(badge)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(line.isError ? WorkspaceTheme.approval : .secondary)
                }
                Text(line.text)
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            (line.isError ? WorkspaceTheme.approval.opacity(0.08) : Color.primary.opacity(0.04)),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(line.isError ? WorkspaceTheme.approval.opacity(0.28) : WorkspaceTheme.borderSubtle, lineWidth: 0.75)
        )
    }
}

/// Single-WebView discussion stream with KaTeX math, real HTML tables, code-block copy, and smart auto-follow scroll.
private struct DiscussionWebStream: NSViewRepresentable {
    let lines: [DiscussionLine]
    let hasOlder: Bool
    let loadingHistory: Bool
    let scrollTrigger: Int
    let onOpenLink: (String) -> Void
    let onVisitDesk: (String) -> Void
    let onLoadOlder: () -> Void

    static var bundledURL: URL? {
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("paper-editor"),
              FileManager.default.fileExists(atPath: dir.appendingPathComponent("discussion.html").path) else {
            return nil
        }
        return dir.appendingPathComponent("discussion.html")
    }

    final class Coordinator: NSObject, WKScriptMessageHandler {
        var parent: DiscussionWebStream
        var ready = false
        var lastTrigger = 0
        var lastPayloadJSON = ""
        weak var webView: WKWebView?

        init(_ parent: DiscussionWebStream) { self.parent = parent }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let dict = message.body as? [String: Any], let type = dict["type"] as? String else { return }
            switch type {
            case "ready":
                ready = true
                pushState()
            case "openLink":
                if let target = dict["target"] as? String { parent.onOpenLink(target) }
            case "visitDesk":
                if let id = dict["id"] as? String { parent.onVisitDesk(id) }
            case "loadOlder":
                parent.onLoadOlder()
            case "copy":
                if let text = dict["text"] as? String {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
            default: break
            }
        }

        func pushState() {
            guard ready, let web = webView else { return }
            struct LineDTO: Encodable {
                let id, label, text: String
                let mine, isStreaming, isError: Bool
                let deskID, deskTitle, badge: String?
            }
            struct StateDTO: Encodable {
                let lines: [LineDTO]
                let hasOlder: Bool
                let loadingHistory: Bool
            }
            let dto = StateDTO(
                lines: parent.lines.map {
                    LineDTO(id: $0.id, label: $0.label, text: $0.text, mine: $0.mine,
                            isStreaming: $0.isStreaming, isError: $0.isError,
                            deskID: $0.deskID, deskTitle: $0.deskTitle, badge: $0.badge)
                },
                hasOlder: parent.hasOlder,
                loadingHistory: parent.loadingHistory
            )
            guard let data = try? JSONEncoder().encode(dto),
                  let json = String(data: data, encoding: .utf8) else { return }
            if json != lastPayloadJSON {
                lastPayloadJSON = json
                web.evaluateJavaScript("window.lumioDiscussion && window.lumioDiscussion.render(\(json));", completionHandler: nil)
            }
            if parent.scrollTrigger != lastTrigger {
                lastTrigger = parent.scrollTrigger
                web.evaluateJavaScript("window.lumioDiscussion && window.lumioDiscussion.scrollToBottom();", completionHandler: nil)
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "lumio")
        let web = WKWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        context.coordinator.webView = web
        if let url = Self.bundledURL {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        return web
    }

    func updateNSView(_ web: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.pushState()
    }
}

struct DiscussionColumn: View {
    @ObservedObject var model: WorkspaceModel
    @FocusState private var editing: Bool
    @State private var pinBottom = true
    @State private var scrollTrigger = 0

    private var discussion: DiscussionStore { model.discussionStore }
    private var operations: OperationsStore { model.operationsStore }

    private var canSubmit: Bool {
        discussion.conversation != nil && !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var isSlashMode: Bool {
        model.draft.hasPrefix("/") && !model.draft.contains("\n") && model.draft.count <= 16
    }

    private var openMentionQuery: String? {
        guard let at = model.draft.range(of: "@", options: .backwards) else { return nil }
        let tail = String(model.draft[at.upperBound...])
        guard !tail.contains(" "), !tail.contains("\n"), tail.count <= 24 else { return nil }
        return tail
    }

    private var slashSuggestions: [(cmd: String, label: String, template: String)] {
        let all: [(String, String, String)] = [
            ("/精读", "对当前论文发起后台精读", "请对当前论文发起后台精读，重点梳理方法与实验结论："),
            ("/总结", "总结当前书桌核心进展", "请基于当前书桌上的笔记，总结目前的核心结论与待验证问题。"),
            ("/对比", "对比桌上打开的多份资料", "请对比当前书桌上打开的资料，列出它们在假设、方法和结果上的异同。"),
            ("/任务", "整理成可执行任务", "请把我们刚才的讨论整理成一个明确的任务，并说明验收条件："),
        ]
        let q = model.draft.lowercased()
        return all.filter { $0.0.lowercased().hasPrefix(q) || q == "/" }
    }

    private var mentionSuggestions: [(label: String, icon: String, insert: String)] {
        guard let q = openMentionQuery else { return [] }
        let papers = model.refs.map { ($0.title, "doc.text", "[[\($0.title)]] ") }
        let devices = model.runtimes.map { ($0.name + ($0.online ? " (在线)" : " (离线)"), "desktopcomputer", "@\($0.name) ") }
        let all = papers + devices
        if q.isEmpty { return Array(all.prefix(6)) }
        return Array(all.filter { $0.0.localizedCaseInsensitiveContains(q) }.prefix(6))
    }

    private func insertMention(_ text: String) {
        guard let at = model.draft.range(of: "@", options: .backwards) else { return }
        model.draft.replaceSubrange(at.lowerBound..<model.draft.endIndex, with: text)
    }

    var body: some View {
        VStack(spacing: 0) {
            // Clean minimal header (no confusing tool-count or top "older" clutter)
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(WorkspaceTheme.accent)
                    Text("主讨论")
                        .font(.system(size: 13.5, weight: .semibold))
                }
                Spacer()
                ToolbarIconButton(systemImage: "sidebar.right", help: "收起讨论 ⌘⇧L") {
                    model.session.discussion = false
                }
            }
            .padding(.horizontal, 14)
            .frame(height: WorkspaceTheme.topBarHeight)

            Rectangle()
                .fill(WorkspaceTheme.borderSubtle)
                .frame(height: 1)

            // Message Stream (WebView with KaTeX/Tables/Copy in app bundle; SwiftUI fallback in unit tests)
            if DiscussionWebStream.bundledURL != nil {
                DiscussionWebStream(
                    lines: model.lines,
                    hasOlder: discussion.before != nil,
                    loadingHistory: discussion.loadingHistory,
                    scrollTrigger: scrollTrigger,
                    onOpenLink: model.openLink,
                    onVisitDesk: { model.visit($0, showHUD: true) },
                    onLoadOlder: { Task { await model.history(older: true) } }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ZStack(alignment: .bottom) {
                        ScrollView(.vertical, showsIndicators: false) {
                            LazyVStack(alignment: .leading, spacing: 14) {
                                if discussion.before != nil {
                                    HStack {
                                        Spacer()
                                        Button {
                                            pinBottom = false
                                            Task { await model.history(older: true) }
                                        } label: {
                                            HStack(spacing: 5) {
                                                if discussion.loadingHistory { ProgressView().controlSize(.mini) }
                                                Text("加载更早的消息")
                                                    .font(.system(size: 11.5, weight: .medium))
                                            }
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 4.5)
                                            .background(Color.primary.opacity(0.05), in: Capsule())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(discussion.loadingHistory)
                                        Spacer()
                                    }
                                }
                                if model.lines.isEmpty {
                                    emptyDiscussionState
                                } else {
                                    ForEach(model.lines) { line in
                                        DiscussionTurnCard(
                                            line: line,
                                            onOpenLink: model.openLink,
                                            onVisitDesk: { model.visit($0, showHUD: true) }
                                        )
                                        .id(line.id)
                                    }
                                }
                                Color.clear
                                    .frame(height: 4)
                                    .id("discussion-bottom")
                            }
                            .padding(.horizontal, 14)
                            .padding(.top, 14)
                            .padding(.bottom, 10)
                        }
                        .onAppear {
                            DispatchQueue.main.async {
                                proxy.scrollTo("discussion-bottom", anchor: .bottom)
                            }
                        }
                        .onChange(of: model.lines.last?.id) { _, _ in
                            guard pinBottom else { return }
                            withAnimation(.easeOut(duration: 0.16)) {
                                proxy.scrollTo("discussion-bottom", anchor: .bottom)
                            }
                        }
                        .onChange(of: discussion.partial) { _, _ in
                            guard pinBottom else { return }
                            proxy.scrollTo("discussion-bottom", anchor: .bottom)
                        }
                    }
                }
            }

            // Inline Mira Approval Choice-Card when a pending proposal needs human decision
            if let proposal = model.proposals.first {
                ApprovalChoiceCard(
                    proposal: proposal,
                    busy: model.decidingProposals.contains(proposal.id),
                    onApprove: { Task { await model.decideProposal(proposal.id, accept: true) } },
                    onReject: { Task { await model.decideProposal(proposal.id, accept: false) } },
                    compact: true
                )
                .padding(.horizontal, 12)
                .padding(.top, 6)
            }

            // Feature 2: Floating / Slash Command or @ Mention Menu
            if isSlashMode && !slashSuggestions.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(slashSuggestions, id: \.cmd) { item in
                        Button {
                            model.draft = item.template
                        } label: {
                            HStack(spacing: 8) {
                                Text(item.cmd)
                                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(WorkspaceTheme.accent)
                                Text(item.label)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                                Spacer()
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(6)
                .background(WorkspaceTheme.composer, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(WorkspaceTheme.borderSubtle, lineWidth: 1))
                .padding(.horizontal, 12)
                .padding(.top, 4)
            } else if openMentionQuery != nil && !mentionSuggestions.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(mentionSuggestions.enumerated()), id: \.offset) { _, item in
                        Button {
                            insertMention(item.insert)
                        } label: {
                            HStack(spacing: 7) {
                                Image(systemName: item.icon)
                                    .font(.system(size: 11))
                                    .foregroundStyle(WorkspaceTheme.accent)
                                Text(item.label)
                                    .font(.system(size: 12))
                                    .lineLimit(1)
                                Spacer()
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(6)
                .background(WorkspaceTheme.composer, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(WorkspaceTheme.borderSubtle, lineWidth: 1))
                .padding(.horizontal, 12)
                .padding(.top, 4)
            }

            // Modern Floating Composer Dock
            composerDock
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
                .padding(.top, 4)
        }
        .background(WorkspaceTheme.discussion)
    }

    private var emptyDiscussionState: some View {
        VStack(spacing: 10) {
            Image(systemName: "sun.horizon.fill")
                .font(.system(size: 24))
                .foregroundStyle(WorkspaceTheme.accent.opacity(0.8))
            Text("跨桌共享主讨论")
                .font(.system(size: 14, weight: .semibold))
            Text("每次发言都会自动附带当前书桌与正在阅读的纸张上下文。")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 240)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 64)
    }

    private var composerDock: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Context Chip Bar (Current Desk + Focused/Pinned Paper)
            if let deskTitle = model.desk?.title {
                HStack(spacing: 6) {
                    HStack(spacing: 5) {
                        Image(systemName: "paperclip")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(WorkspaceTheme.accent)
                        Text(deskTitle)
                            .lineLimit(1)
                        if let noteTitle = model.activeContextTitle {
                            Text("·")
                                .foregroundStyle(.tertiary)
                            Text(noteTitle)
                                .lineLimit(1)
                        }
                        if model.draftTitle != nil {
                            Button { model.clearDraftFocus() } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 8.5, weight: .bold))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .help("取消固定引用")
                        }
                    }
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.primary.opacity(0.82))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(WorkspaceTheme.accentSoft, in: Capsule())
                    Spacer(minLength: 0)
                }
            }

            TextField("写下你的想法，基于当前书桌提问…", text: $model.draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .lineLimit(2...7)
                .focused($editing)
                .onChange(of: model.composerFocusToken) { _, _ in
                    DispatchQueue.main.async {
                        editing = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) {
                            if let editor = NSApp.keyWindow?.firstResponder as? NSTextView {
                                let end = (editor.string as NSString).length
                                editor.setSelectedRange(NSRange(location: end, length: 0))
                                editor.scrollRangeToVisible(NSRange(location: end, length: 0))
                            }
                        }
                    }
                }
                .onSubmit {
                    pinBottom = true
                    scrollTrigger += 1
                    model.submit()
                }

            HStack(spacing: 8) {
                Text("/ 指令 · @ 引用 · ⌘↩ 发送")
                    .font(.system(size: 10.5, weight: .medium, design: .rounded))
                    .foregroundStyle(.tertiary)
                Spacer()
                if model.activeTurnRequestID != nil {
                    Button {
                        Task { await model.stopActiveChat() }
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 26, height: 26)
                            .background(Circle().fill(WorkspaceTheme.danger))
                    }
                    .buttonStyle(.plain)
                    .help("停止当前回复")
                    .disabled(model.stoppingChat)
                }
                Button {
                    pinBottom = true
                    scrollTrigger += 1
                    model.submit()
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(canSubmit ? Color.white : Color.secondary.opacity(0.5))
                        .frame(width: 26, height: 26)
                        .background(
                            Circle().fill(canSubmit ? WorkspaceTheme.accent : Color.primary.opacity(0.08))
                        )
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.return, modifiers: .command)
                .help("发送 ⌘↩")
                .disabled(!canSubmit)
            }
        }
        .padding(12)
        .background(
            WorkspaceTheme.composer,
            in: RoundedRectangle(cornerRadius: WorkspaceTheme.composerCornerRadius, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.composerCornerRadius, style: .continuous)
                .stroke(editing ? WorkspaceTheme.borderFocused : WorkspaceTheme.borderSubtle, lineWidth: editing ? 1.2 : 1)
        )
        .shadow(color: Color.black.opacity(0.06), radius: 12, y: 4)
    }
}
