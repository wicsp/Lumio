import AppKit
import SwiftUI

/// Phase 2: Seamless inline Markdown editor with versioned save (PUT /v2/knowledge/notes/:id/document)
/// and collapsible Backlinks bar.
struct InlineNoteEditorView: View {
    @ObservedObject var model: WorkspaceModel
    @State private var wikiHits: [WorkRef] = []

    /// Detect an unclosed `[[query` at the end of the editor text for instant wikilink autocomplete.
    private var openWikiQuery: String? {
        guard let open = model.editBody.range(of: "[[", options: .backwards) else { return nil }
        let tail = String(model.editBody[open.upperBound...])
        guard !tail.contains("]]"), !tail.contains("\n"), tail.count <= 40 else { return nil }
        return tail
    }

    private func insertWikiLink(_ ref: WorkRef) {
        guard let open = model.editBody.range(of: "[[", options: .backwards) else { return }
        model.editBody.replaceSubrange(open.lowerBound..<model.editBody.endIndex, with: "[[\(ref.title)]]")
        wikiHits = []
    }

    var body: some View {
        VStack(spacing: 0) {
            // Editor Top Bar
            HStack(spacing: 10) {
                Image(systemName: "pencil.line")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(WorkspaceTheme.accent)
                TextField("笔记标题", text: $model.editTitle)
                    .textFieldStyle(.plain)
                    .font(.system(size: 16, weight: .semibold))

                Spacer(minLength: 8)

                if let status = model.editStatus {
                    Text(status)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(status.contains("失败") || status.contains("冲突") ? WorkspaceTheme.danger : .secondary)
                } else if model.isEditDirty {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(WorkspaceTheme.approval)
                            .frame(width: 6, height: 6)
                        Text("未保存")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                }

                Button("取消") { model.cancelEditing() }
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .buttonStyle(.plain)
                    .keyboardShortcut(.cancelAction)

                Button {
                    Task { await model.saveEditing(exitAfter: false) }
                } label: {
                    HStack(spacing: 5) {
                        if model.savingNote { ProgressView().controlSize(.mini) }
                        Text("保存")
                        Text("⌘S").font(.system(size: 10.5)).opacity(0.75)
                    }
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 5)
                    .background(
                        model.isEditDirty ? WorkspaceTheme.accent : WorkspaceTheme.accent.opacity(0.55),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
                .keyboardShortcut("s", modifiers: .command)
                .disabled(model.savingNote)

                Button {
                    Task {
                        if model.isEditDirty { await model.saveEditing(exitAfter: true) }
                        else { model.cancelEditing() }
                    }
                } label: {
                    Text("完成")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(WorkspaceTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(WorkspaceTheme.accentSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 20)
            .frame(height: 48)
            .background(WorkspaceTheme.paper)

            Rectangle()
                .fill(WorkspaceTheme.borderSubtle)
                .frame(height: 1)

            // Markdown Source TextView
            MarkdownSourceEditor(text: $model.editBody)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(WorkspaceTheme.paper)

            // Feature 1: Live [[ Wikilink Autocomplete Bar
            if openWikiQuery != nil && !wikiHits.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        Text("双链补全")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(WorkspaceTheme.accent)
                        ForEach(wikiHits.prefix(6)) { hit in
                            Button { insertWikiLink(hit) } label: {
                                Label(hit.title, systemImage: "link")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .lineLimit(1)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(WorkspaceTheme.accentSoft, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 7)
                }
                .background(WorkspaceTheme.paperDim)
                .overlay(alignment: .top) { Rectangle().fill(WorkspaceTheme.borderSubtle).frame(height: 1) }
            }

            if let links = model.focusedBacklinks, !links.isEmpty {
                BacklinksStrip(links: links, onOpen: { id in
                    model.cancelEditing()
                    model.openLink("lumio:" + id)
                })
            }
        }
        .task(id: openWikiQuery) {
            guard let query = openWikiQuery else { wikiHits = []; return }
            try? await Task.sleep(for: .milliseconds(160))
            guard !Task.isCancelled else { return }
            wikiHits = (try? await model.hub.workSearch(query)) ?? []
        }
        .background(WorkspaceTheme.paper)
        .clipShape(RoundedRectangle(cornerRadius: WorkspaceTheme.paperCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.paperCornerRadius, style: .continuous)
                .stroke(WorkspaceTheme.borderFocused, lineWidth: 1.2)
        )
        .shadow(color: Color.black.opacity(0.08), radius: 18, y: 6)
        .frame(maxWidth: 860)
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
    }
}

/// Native AppKit NSTextView for smooth, comfortable long-form Markdown editing.
private struct MarkdownSourceEditor: NSViewRepresentable {
    @Binding var text: String

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: MarkdownSourceEditor
        var syncing = false

        init(_ parent: MarkdownSourceEditor) { self.parent = parent }

        func textDidChange(_ notification: Notification) {
            guard !syncing, let view = notification.object as? NSTextView else { return }
            parent.text = view.string
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        let view = scroll.documentView as! NSTextView
        view.drawsBackground = false
        view.isEditable = true
        view.isSelectable = true
        view.isRichText = false
        view.allowsUndo = true
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticSpellingCorrectionEnabled = false
        view.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        view.textColor = .labelColor
        view.insertionPointColor = WorkspaceTheme.accentNS
        view.textContainerInset = NSSize(width: 32, height: 22)
        let para = NSMutableParagraphStyle()
        para.lineHeightMultiple = 1.55
        view.defaultParagraphStyle = para
        view.typingAttributes = [
            .font: NSFont.monospacedSystemFont(ofSize: 14, weight: .regular),
            .foregroundColor: NSColor.labelColor,
            .paragraphStyle: para,
        ]
        view.delegate = context.coordinator
        view.string = text
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? NSTextView, view.string != text else { return }
        context.coordinator.syncing = true
        let selected = view.selectedRange()
        view.string = text
        let clamped = NSRange(location: min(selected.location, (text as NSString).length), length: 0)
        view.setSelectedRange(clamped)
        context.coordinator.syncing = false
    }
}

/// Compact collapsible backlinks strip shown at the bottom of the active note or editor.
struct BacklinksStrip: View {
    let links: WorkNoteLinks
    let onOpen: (String) -> Void
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeOut(duration: 0.16)) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    Image(systemName: "arrow.uturn.backward.circle")
                        .font(.system(size: 11.5))
                        .foregroundStyle(WorkspaceTheme.accent)
                    Text("反向链接")
                        .font(.system(size: 11.5, weight: .semibold))
                    Text("\(links.allIncoming.count)")
                        .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.primary.opacity(0.055), in: Capsule())
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(links.allIncoming) { link in
                            Button {
                                if link.kind != "task" { onOpen(link.id) }
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: link.kind == "task" ? "checklist" : (link.kind == "ai-note" ? "sparkles" : "doc.text"))
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(link.kind == "task" ? WorkspaceTheme.approval : WorkspaceTheme.accent)
                                    Text(link.title)
                                        .font(.system(size: 11.5, weight: .medium))
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Color.primary.opacity(0.045), in: Capsule())
                                .overlay(Capsule().stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
        .background(WorkspaceTheme.paperDim)
        .overlay(alignment: .top) {
            Rectangle().fill(WorkspaceTheme.borderSubtle).frame(height: 1)
        }
    }
}
