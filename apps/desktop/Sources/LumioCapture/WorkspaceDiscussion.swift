import AppKit
import SwiftUI

struct DiscussionLine: Equatable {
    let id: String
    let label: String
    let text: String
    let mine: Bool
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
            rows.append(DiscussionLine(id: message.id, label: header, text: message.content, mine: mine))
            seen.insert(message.requestID)
            guard mine else { continue }
            if message.status == "running" && !answered.contains(message.requestID) {
                rows.append(streamLine(message.requestID))
            } else if ["cancelled","failed","unknown"].contains(message.status) {
                rows.append(DiscussionLine(id: "ended-" + message.requestID, label: "Lumio",
                    text: message.status == "cancelled" ? "已停止" : "这次回复未完成，请先核对执行结果。", mine: false))
            }
        }
        for input in session.outbox where !seen.contains(input.requestID) {
            let state = session.submitted.contains(input.requestID) ? "已接收" : "保存在本机"
            rows.append(DiscussionLine(id: input.requestID, label: "你   ·   " + state, text: input.message, mine: true))
            if sending == input.requestID { rows.append(streamLine(input.requestID)) }
        }
        return rows
    }
    private func streamLine(_ id: String) -> DiscussionLine {
        DiscussionLine(id: "flow-" + id, label: "Lumio", text: sending == id && !partial.isEmpty ? partial : "正在回复…", mine: false)
    }
}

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
        text.linkTextAttributes = [.foregroundColor: WorkspaceMarkdown.accent, .underlineStyle: NSUnderlineStyle.single.rawValue]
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
                .foregroundColor: row.mine ? NSColor.secondaryLabelColor : WorkspaceMarkdown.accent])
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
        // Asking NSTextView to scroll to an existing offset can snap it to a different
        // line. Appending below a reader must not cause a second user scroll.
        if following || prepended {
            scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, y)))
        } else if scroll.contentView.bounds.origin != offset.origin {
            let last = max(0, text.frame.height - scroll.contentView.bounds.height)
            scroll.contentView.setBoundsOrigin(NSPoint(x: 0, y: min(last, max(0, offset.minY))))
        }
        scroll.reflectScrolledClipView(scroll.contentView)
        // SwiftUI assigns the actual width after makeNSView. TextKit reflows once more.
        // Only correct the inaugural scroll if nobody has scrolled in the meantime.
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

struct DiscussionColumn: View {
    @ObservedObject var model: WorkspaceModel
    @FocusState private var editing: Bool
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("讨论").font(.headline)
                Spacer()
                if model.before != nil {
                    Button("更早的消息") { Task { await model.history(older: true) } }
                        .font(.caption).disabled(model.loadingHistory)
                }
                Button { model.session.discussion = false } label: { Image(systemName: "sidebar.right") }
                    .help("收起讨论")
            }.padding(.horizontal, 20).frame(height: 54)
            Divider()
            DiscussionLog(lines: model.lines, link: model.openLink)
                .overlay {
                    if model.lines.isEmpty {
                        Text("从这里开始讨论").foregroundStyle(.secondary)
                    }
                }
            VStack(alignment: .leading, spacing: 10) {
                if let title = model.draftTitle {
                    Text(title).lineLimit(1).font(.caption).foregroundStyle(.secondary)
                }
                TextField("写下你的想法…", text: $model.draft, axis: .vertical)
                    .textFieldStyle(.plain).font(.system(size: 15)).lineLimit(2...7)
                    .focused($editing)
                    .onSubmit { model.submit() }
                HStack {
                    Text(model.desk?.title ?? "讨论").lineLimit(1).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button { model.submit() } label: {
                        Image(systemName: "arrow.up.circle.fill").font(.system(size: 24)).foregroundStyle(Color.accentColor)
                    }.keyboardShortcut(.return, modifiers: .command)
                        .help("发送 ⌘↩").disabled(model.conversation == nil || model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(14).background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 15))
            .overlay(RoundedRectangle(cornerRadius: 15).stroke(Color.secondary.opacity(0.16)))
            .padding(14)
        }
        .buttonStyle(.plain)
        .background(Color(nsColor: .textBackgroundColor))
    }
}
