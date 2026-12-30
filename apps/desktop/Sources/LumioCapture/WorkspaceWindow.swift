import AppKit
import SwiftUI

@MainActor
final class WorkspaceWindow: NSObject, NSWindowDelegate {
    let model: WorkspaceModel
    let window: NSWindow
    private var sync: Task<Void, Never>?

    init(hub: Hub) {
        let model = WorkspaceModel(hub: hub)
        self.model = model
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860),
            styleMask: [.titled, .closable, .resizable, .miniaturizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        super.init()
        window.title = "Lumio"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = false
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = NSHostingView(rootView: WorkspaceView(model: model))
        window.minSize = NSSize(width: 820, height: 540)
        if let screen = NSScreen.main {
            window.setContentSize(NSSize(
                width: min(1480, screen.visibleFrame.width * 0.93),
                height: min(960, screen.visibleFrame.height * 0.89)
            ))
        }
        window.center()
        window.setFrameAutosaveName("LumioReadingRoom")
    }

    func show() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        guard sync == nil else { return }
        sync = Task { [weak model] in
            await model?.refresh()
            while let model, !Task.isCancelled {
                let active = !model.session.outbox.isEmpty || model.messages.contains { $0.status == "running" }
                do { try await Task.sleep(for: .seconds(active ? 3 : 18)) } catch { return }
                await model.poll()
            }
        }
    }

    func windowWillClose(_ notification: Notification) {
        sync?.cancel()
        sync = nil
        model.flush()
    }

    func invalidate() {
        window.close()
        model.invalidate()
    }
}

struct WorkspaceView: View {
    @ObservedObject var model: WorkspaceModel

    private var deskIndex: Int? {
        model.desks.firstIndex(where: { $0.id == model.session.selected })
    }

    private var centerTopBar: some View {
        HStack(spacing: 8) {
            if !model.session.sidebar {
                // Leave room for macOS traffic lights when the left rail is collapsed
                Spacer().frame(width: 68)
                ToolbarIconButton(systemImage: "sidebar.left", help: "展开侧栏 ⌘\\") {
                    withAnimation(.easeOut(duration: 0.18)) { model.session.sidebar = true }
                }
            }

            // Active Desk selector pill
            Menu {
                ForEach(model.desks) { desk in
                    Button { model.visit(desk.id) } label: {
                        if model.session.selected == desk.id {
                            Label(desk.title, systemImage: "checkmark")
                        } else {
                            Text(desk.title)
                        }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Text(
                        model.showTasks ? "任务"
                            : model.showPersonal ? "日程与待办"
                            : model.inbox ? "Agent 收件箱"
                            : model.overview ? "书桌总览"
                            : (model.desk?.title ?? "书桌")
                    )
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if model.isCenterShowingDesk, let i = deskIndex {
                        Text("\(i + 1)/\(model.desks.count)")
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(Color.primary.opacity(0.055), in: Capsule())
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .menuStyle(.borderlessButton)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 320, alignment: .leading)

            if !model.overview, let i = deskIndex {
                HStack(spacing: 2) {
                    ToolbarIconButton(
                        systemImage: "chevron.up",
                        help: "上一张书桌 ⌘⌥↑",
                        disabled: i == 0,
                        size: 24
                    ) { model.step(-1) }
                    ToolbarIconButton(
                        systemImage: "chevron.down",
                        help: "下一张书桌 ⌘⌥↓",
                        disabled: i + 1 == model.desks.count,
                        size: 24
                    ) { model.step(1) }
                }
            }

            Spacer(minLength: 8)

            if model.isCenterShowingDesk && model.canEditFocusedNote && !model.isEditing {
                Button {
                    model.beginEditingFocusedNote()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "pencil")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text("编辑")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(.primary.opacity(0.82))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Color.primary.opacity(0.055), in: Capsule())
                }
                .buttonStyle(.plain)
                .help("内联编辑笔记 ⌘E")
            }

            if model.isCenterShowingDesk && !model.isEditing {
                ToolbarIconButton(systemImage: "square.and.pencil", help: "新建笔记 ⌘N") {
                    model.showNewNoteSheet = true
                }
            }

            if model.isCenterShowingDesk && model.canTogglePDF {
                Button {
                    model.toggleSource()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: model.displayingSource ? "doc.richtext" : "doc.text")
                            .font(.system(size: 11))
                        Text(model.displayingSource ? "阅读 PDF" : "查看源笔记")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(WorkspaceTheme.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(WorkspaceTheme.accentSoft, in: Capsule())
                }
                .buttonStyle(.plain)
            }

            if !model.overview && model.desk?.home != nil {
                ToolbarIconButton(systemImage: "house", help: "打开书桌首页") {
                    model.reopenHome()
                }
            }

            ToolbarIconButton(
                systemImage: "square.grid.2x2",
                help: "书桌总览 ⌘⇧O",
                active: model.overview
            ) {
                withAnimation(.easeOut(duration: 0.16)) { model.overview.toggle() }
            }

            ToolbarIconButton(
                systemImage: model.isFocusMode ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                help: "专注模式 ⌘⇧F",
                active: model.isFocusMode
            ) {
                withAnimation(.easeOut(duration: 0.18)) { model.toggleFocusMode() }
            }

            ToolbarIconButton(systemImage: "magnifyingglass", help: "搜索笔记与书桌 ⌘K") {
                model.query = ""
                model.search = true
            }

            if !model.session.discussion {
                ToolbarIconButton(systemImage: "sidebar.right", help: "展开主讨论 ⌘⇧L") {
                    withAnimation(.easeOut(duration: 0.18)) { model.session.discussion = true }
                }
            }
        }
        .padding(.horizontal, 14)
        .frame(height: WorkspaceTheme.topBarHeight)
    }

    var body: some View {
        ZStack {
            HStack(spacing: 0) {
                if model.session.sidebar {
                    WorkspaceSidebar(model: model)
                        .frame(width: WorkspaceTheme.sidebarWidth)
                        .transition(.move(edge: .leading).combined(with: .opacity))
                    Rectangle()
                        .fill(WorkspaceTheme.borderSubtle)
                        .frame(width: 1)
                }

                // Center Interactive Desk Stage
                VStack(spacing: 0) {
                    centerTopBar

                    if let notice = model.notice {
                        noticeBanner(notice)
                    } else if model.offline, let synced = model.synced {
                        offlineBanner(synced)
                    }

                    ZStack {
                        if model.showTasks {
                            WorkspaceTasksView(model: model)
                                .transition(.opacity)
                        } else if model.showPersonal {
                            WorkspacePersonalView(model: model)
                                .transition(.opacity)
                        } else if model.inbox {
                            WorkspaceInboxView(model: model)
                                .transition(.opacity)
                        } else if model.overview {
                            DeskOverviewGrid(model: model)
                                .transition(.opacity.combined(with: .scale(scale: 0.985)))
                        } else if model.isEditing {
                            InlineNoteEditorView(model: model)
                                .transition(.opacity)
                        } else if model.layout == nil && model.notice == nil {
                            VStack(spacing: 12) {
                                ProgressView()
                                    .controlSize(.regular)
                                Text("正在连接 Lumio…")
                                    .font(.system(size: 13))
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else if model.pages.isEmpty {
                            emptyDeskView
                        } else {
                            VStack(spacing: 0) {
                                WorkspaceReader(
                                    deskID: model.session.selected,
                                    pages: model.pages,
                                    selectedID: model.focus,
                                    positions: $model.session.offsets,
                                    select: model.select,
                                    openLink: model.openLink,
                                    close: { model.session.close($0) },
                                    switchDesk: model.step,
                                    pinToDiscussion: { model.pinToDiscussion($0) }
                                )
                                .padding(.horizontal, 16)
                                .padding(.top, 4)
                                .padding(.bottom, model.pages.count > 1 ? 46 : 12)

                                if let links = model.focusedBacklinks, !links.isEmpty {
                                    BacklinksStrip(links: links, onOpen: { id in model.openLink("lumio:" + id) })
                                }
                            }
                        }

                        // Floating Paper Rail at bottom center
                        if model.isCenterShowingDesk && !model.isEditing && !model.pages.isEmpty {
                            VStack {
                                Spacer()
                                PaperRailView(
                                    pages: model.pages,
                                    selectedID: model.focus,
                                    onSelect: model.select,
                                    onAdd: { model.query = ""; model.search = true }
                                )
                                .padding(.bottom, (model.focusedBacklinks?.isEmpty == false) ? 46 : 10)
                            }
                        }

                        // Floating Desk Switch HUD at top center
                        if let hud = model.deskHUD {
                            VStack {
                                Text(hud)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 7)
                                    .background(.ultraThinMaterial, in: Capsule())
                                    .overlay(Capsule().stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
                                    .shadow(color: Color.black.opacity(0.14), radius: 14, y: 6)
                                    .padding(.top, 10)
                                Spacer()
                            }
                            .allowsHitTesting(false)
                            .transition(.opacity.combined(with: .move(edge: .top)))
                        }
                    }
                    .animation(.easeOut(duration: 0.16), value: model.deskHUD)
                    .animation(.easeOut(duration: 0.16), value: model.overview)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(WorkspaceTheme.canvas)

                if model.session.discussion {
                    Rectangle()
                        .fill(WorkspaceTheme.borderSubtle)
                        .frame(width: 1)
                    DiscussionColumn(model: model)
                        .frame(minWidth: 320, idealWidth: WorkspaceTheme.discussionIdealWidth, maxWidth: 420)
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }

            // Hidden keyboard shortcut bindings
            keyboardShortcuts

            // Floating Frosted Command Palette (⌘K)
            if model.search {
                Color.black.opacity(0.24)
                    .ignoresSafeArea()
                    .onTapGesture { model.search = false }
                    .transition(.opacity)
                WorkspaceCommandPalette(model: model)
                    .transition(.opacity.combined(with: .scale(scale: 0.97)))
                    .zIndex(20)
            }
        }
        .animation(.easeOut(duration: 0.15), value: model.search)
        .tint(WorkspaceTheme.accent)
        .ignoresSafeArea(.container, edges: .top)
        .sheet(isPresented: $model.showNewDeskSheet) { NewDeskSheet(model: model) }
        .sheet(isPresented: $model.showNewNoteSheet) { NewNoteSheet(model: model) }
    }

    private func noticeBanner(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(WorkspaceTheme.approval)
            Text(text)
                .font(.system(size: 12))
                .foregroundStyle(.primary.opacity(0.85))
                .textSelection(.enabled)
            Spacer()
            Button("关闭") { model.notice = nil }
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(WorkspaceTheme.accent)
                .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(WorkspaceTheme.approval.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private func offlineBanner(_ synced: Date) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "icloud.slash")
                .font(.system(size: 11))
            Text("离线阅读 · 最近同步 " + synced.formatted(date: .abbreviated, time: .shortened))
                .font(.system(size: 11.5))
        }
        .foregroundStyle(.secondary)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(Color.primary.opacity(0.045), in: Capsule())
        .padding(.bottom, 6)
    }

    private var emptyDeskView: some View {
        VStack(spacing: 14) {
            ZStack {
                Circle()
                    .fill(WorkspaceTheme.accentSoft)
                    .frame(width: 56, height: 56)
                Image(systemName: "rectangle.stack")
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(WorkspaceTheme.accent)
            }
            VStack(spacing: 4) {
                Text("这张书桌还是空的")
                    .font(.system(size: 15, weight: .semibold))
                Text("搜索笔记铺到桌上，或在右侧直接向 Lumio 提问")
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 10) {
                Button {
                    model.query = ""
                    model.search = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass")
                        Text("铺开笔记")
                        Text("⌘K").font(.system(size: 11)).opacity(0.75)
                    }
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(WorkspaceTheme.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)

                if model.desk?.home != nil {
                    Button {
                        model.reopenHome()
                    } label: {
                        Text("打开首页")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var keyboardShortcuts: some View {
        ZStack {
            Button("") { model.query = ""; model.search = true }.keyboardShortcut("k", modifiers: .command)
            Button("") { Task { await model.refresh() } }.keyboardShortcut("r", modifiers: .command)
            Button("") { withAnimation(.easeOut(duration: 0.18)) { model.session.sidebar.toggle() } }
                .keyboardShortcut("\\", modifiers: .command)
            Button("") { withAnimation(.easeOut(duration: 0.18)) { model.session.discussion.toggle() } }
                .keyboardShortcut("l", modifiers: [.command, .shift])
            Button("") { withAnimation(.easeOut(duration: 0.18)) { model.toggleFocusMode() } }
                .keyboardShortcut("f", modifiers: [.command, .shift])
            Button("") { withAnimation(.easeOut(duration: 0.16)) { if model.overview { model.clearSecondaryViews() } else { model.showView("overview") } } }
                .keyboardShortcut("o", modifiers: [.command, .shift])
            Button("") { withAnimation(.easeOut(duration: 0.16)) { if model.inbox { model.clearSecondaryViews() } else { model.showView("inbox") } } }
                .keyboardShortcut("i", modifiers: [.command, .shift])
            Button("") { withAnimation(.easeOut(duration: 0.16)) { if model.showTasks { model.clearSecondaryViews() } else { model.showView("tasks") } } }
                .keyboardShortcut("t", modifiers: [.command, .shift])
            Button("") { withAnimation(.easeOut(duration: 0.16)) { if model.showPersonal { model.clearSecondaryViews() } else { model.showView("personal") } } }
                .keyboardShortcut("p", modifiers: [.command, .shift])
            Button("") { model.showNewNoteSheet = true }
                .keyboardShortcut("n", modifiers: .command)
            Button("") {
                if model.isEditing {
                    Task {
                        if model.isEditDirty { await model.saveEditing(exitAfter: true) }
                        else { model.cancelEditing() }
                    }
                } else if model.canEditFocusedNote {
                    model.beginEditingFocusedNote()
                }
            }.keyboardShortcut("e", modifiers: .command)
            Button("") { model.step(-1) }.keyboardShortcut(.upArrow, modifiers: [.command, .option])
            Button("") { model.step(1) }.keyboardShortcut(.downArrow, modifiers: [.command, .option])
            Button("") { model.stepPaper(-1) }.keyboardShortcut("[", modifiers: .command)
            Button("") { model.stepPaper(1) }.keyboardShortcut("]", modifiers: .command)
        }
        .frame(width: 0, height: 0)
        .opacity(0.001)
    }
}

/// Bottom floating minimap capsule showing all papers on the active desk.
private struct PaperRailView: View {
    let pages: [ReaderPage]
    let selectedID: String?
    let onSelect: (String) -> Void
    let onAdd: () -> Void
    @State private var hoveredID: String?

    var body: some View {
        HStack(spacing: 6) {
            ForEach(pages) { page in
                let isSelected = page.id == selectedID
                let isHovered = page.id == hoveredID
                Button { onSelect(page.id) } label: {
                    HStack(spacing: 4) {
                        Capsule()
                            .fill(isSelected ? WorkspaceTheme.accent : Color.primary.opacity(isHovered ? 0.45 : 0.22))
                            .frame(width: isSelected ? 22 : 8, height: 6)
                        if isSelected || isHovered {
                            Text(page.title)
                                .font(.system(size: 11, weight: isSelected ? .semibold : .regular))
                                .foregroundStyle(isSelected ? .primary : .secondary)
                                .lineLimit(1)
                                .frame(maxWidth: 140)
                        }
                    }
                    .padding(.horizontal, isSelected || isHovered ? 6 : 2)
                    .padding(.vertical, 4)
                    .background(
                        Capsule().fill(isSelected ? WorkspaceTheme.accentSoft : Color.clear)
                    )
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .onHover { hovering in
                    withAnimation(.easeOut(duration: 0.14)) {
                        hoveredID = hovering ? page.id : (hoveredID == page.id ? nil : hoveredID)
                    }
                }
            }

            Divider().frame(height: 12).opacity(0.45)

            Button(action: onAdd) {
                Image(systemName: "plus")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 22, height: 22)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help("铺开笔记 ⌘K")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
        .shadow(color: Color.black.opacity(0.08), radius: 12, y: 4)
        .animation(.spring(response: 0.26, dampingFraction: 0.85), value: selectedID)
    }
}

/// Desk Mission Control overview grid (⌘⇧O).
private struct DeskOverviewGrid: View {
    @ObservedObject var model: WorkspaceModel
    private let columns = [GridItem(.adaptive(minimum: 250, maximum: 340), spacing: 16)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text("全部书桌")
                        .font(.system(size: 18, weight: .semibold))
                    Text("\(model.desks.count)")
                        .font(.system(size: 12, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Color.primary.opacity(0.06), in: Capsule())
                    Spacer()
                }

                LazyVGrid(columns: columns, spacing: 16) {
                    ForEach(model.desks) { desk in
                        DeskOverviewCard(
                            desk: desk,
                            papers: model.visibleRefs(for: desk.id),
                            isSelected: model.session.selected == desk.id,
                            hasDraft: !(model.session.drafts[desk.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
                            onOpen: { model.visit(desk.id) },
                            onOpenPaper: { paperID in model.visitPaper(deskID: desk.id, paperID: paperID) }
                        )
                    }
                }
            }
            .padding(24)
        }
    }
}

private struct DeskOverviewCard: View {
    let desk: WorkDesk
    let papers: [WorkRef]
    let isSelected: Bool
    let hasDraft: Bool
    let onOpen: () -> Void
    let onOpenPaper: (String) -> Void
    @State private var hovered = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Circle()
                    .fill(isSelected ? WorkspaceTheme.accent : Color.secondary.opacity(0.3))
                    .frame(width: 8, height: 8)
                Text(desk.title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .lineLimit(1)
                Spacer()
                if hasDraft {
                    Label("草稿", systemImage: "pencil.line")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(WorkspaceTheme.approval)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WorkspaceTheme.approval.opacity(0.12), in: Capsule())
                }
            }

            if papers.isEmpty {
                Text("暂无打开的纸张")
                    .font(.system(size: 12))
                    .foregroundStyle(.tertiary)
                    .frame(maxWidth: .infinity, minHeight: 72, alignment: .center)
                    .background(Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            } else {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(papers.prefix(3)) { paper in
                        Button { onOpenPaper(paper.id) } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "doc.text")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(WorkspaceTheme.accent)
                                Text(paper.title)
                                    .font(.system(size: 12))
                                    .foregroundStyle(.primary.opacity(0.86))
                                    .lineLimit(1)
                                Spacer()
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    if papers.count > 3 {
                        Text("还有 \(papers.count - 3) 张纸…")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .padding(.leading, 8)
                    }
                }
            }

            HStack {
                Text("\(papers.count) 张纸")
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(.secondary)
                Spacer()
                Text(isSelected ? "当前书桌" : "打开书桌 →")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(WorkspaceTheme.accent)
            }
        }
        .padding(16)
        .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: WorkspaceTheme.paperCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.paperCornerRadius, style: .continuous)
                .stroke(isSelected ? WorkspaceTheme.borderFocused : (hovered ? WorkspaceTheme.accent.opacity(0.25) : WorkspaceTheme.borderSubtle), lineWidth: isSelected ? 1.5 : 1)
        )
        .shadow(color: Color.black.opacity(hovered ? 0.09 : 0.04), radius: hovered ? 16 : 8, y: hovered ? 6 : 3)
        .onHover { hovered = $0 }
        .onTapGesture(perform: onOpen)
    }
}

/// Raycast / Orca style floating frosted-glass Command Palette (⌘K).
private struct WorkspaceCommandPalette: View {
    @ObservedObject var model: WorkspaceModel
    @FocusState private var editing: Bool
    @State private var selectedIndex = 0

    private enum PaletteItem: Identifiable {
        case desk(WorkDesk)
        case note(WorkRef)

        var id: String {
            switch self {
            case .desk(let d): return "desk:" + d.id
            case .note(let r): return "note:" + r.id
            }
        }
    }

    private var matchingDesks: [WorkDesk] {
        let q = model.query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return model.desks }
        return model.desks.filter { $0.title.localizedCaseInsensitiveContains(q) }
    }

    private var items: [PaletteItem] {
        let q = model.query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty {
            return matchingDesks.map(PaletteItem.desk)
        }
        return model.results.map(PaletteItem.note) + matchingDesks.map(PaletteItem.desk)
    }

    private func activate(_ item: PaletteItem) {
        model.search = false
        switch item {
        case .desk(let desk): model.visit(desk.id, showHUD: true)
        case .note(let ref): model.open(ref)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(WorkspaceTheme.accent)
                TextField("搜索笔记或切换书桌…", text: $model.query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 16))
                    .focused($editing)
                    .onSubmit {
                        if items.indices.contains(selectedIndex) { activate(items[selectedIndex]) }
                        else if let first = items.first { activate(first) }
                    }
                if model.searching {
                    ProgressView().controlSize(.small)
                }
                Button { model.search = false } label: {
                    Text("ESC")
                        .font(.system(size: 10, weight: .semibold, design: .rounded))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)

            Divider().opacity(0.5)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 3) {
                    if items.isEmpty && !model.searching {
                        Text(model.query.isEmpty ? "输入笔记标题或关键词" : "没有找到匹配的笔记或书桌")
                            .font(.system(size: 13))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 32)
                    } else {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            Button { activate(item) } label: {
                                HStack(spacing: 10) {
                                    switch item {
                                    case .desk(let desk):
                                        Image(systemName: "rectangle.stack")
                                            .font(.system(size: 13))
                                            .foregroundStyle(WorkspaceTheme.accent)
                                            .frame(width: 20)
                                        Text(desk.title)
                                            .font(.system(size: 13.5, weight: .medium))
                                            .lineLimit(1)
                                        Spacer()
                                        Text("书桌")
                                            .font(.system(size: 10.5, weight: .medium))
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Color.primary.opacity(0.055), in: Capsule())
                                    case .note(let ref):
                                        Image(systemName: "doc.text")
                                            .font(.system(size: 13))
                                            .foregroundStyle(.secondary)
                                            .frame(width: 20)
                                        Text(ref.title)
                                            .font(.system(size: 13.5))
                                            .lineLimit(1)
                                        Spacer()
                                        Text("铺上桌")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(.tertiary)
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(index == selectedIndex ? WorkspaceTheme.accentSoft : Color.clear)
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(10)
            }
            .frame(maxHeight: 310)
        }
        .frame(width: 580)
        .background(VisualEffectView(material: .popover, blendingMode: .withinWindow))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(WorkspaceTheme.borderSubtle, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.24), radius: 32, y: 14)
        .padding(.bottom, 80)
        .task(id: model.query) {
            selectedIndex = 0
            await model.find()
        }
        .onAppear { editing = true }
        .onKeyPress(.downArrow) {
            if !items.isEmpty { selectedIndex = min(items.count - 1, selectedIndex + 1) }
            return .handled
        }
        .onKeyPress(.upArrow) {
            selectedIndex = max(0, selectedIndex - 1)
            return .handled
        }
    }
}

private struct NewDeskSheet: View {
    @ObservedObject var model: WorkspaceModel
    @State private var title = ""
    @State private var scope = ""
    @State private var creating = false
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("新建书桌")
                .font(.system(size: 16, weight: .semibold))
            TextField("书桌主题，例如：Transformer 稀疏注意力", text: $title)
                .textFieldStyle(.roundedBorder)
                .focused($focused)
            TextField("可选：这张书桌当前关注的问题或范围", text: $scope, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .lineLimit(2...4)
            HStack {
                Spacer()
                Button("取消") { model.showNewDeskSheet = false }
                    .keyboardShortcut(.cancelAction)
                Button("创建") {
                    guard !creating else { return }
                    creating = true
                    Task {
                        await model.createDesk(title: title, scope: scope)
                        creating = false
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(creating || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(22)
        .frame(width: 420)
        .onAppear { focused = true }
    }
}

private struct NewNoteSheet: View {
    @ObservedObject var model: WorkspaceModel
    @State private var title = ""
    @State private var bodyText = ""
    @State private var creating = false
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("新建笔记")
                .font(.system(size: 16, weight: .semibold))
            TextField("笔记标题", text: $title)
                .textFieldStyle(.roundedBorder)
                .focused($focused)
            TextField("可选：先写几句想法（创建后会直接铺上当前书桌）", text: $bodyText, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .lineLimit(3...6)
            HStack {
                Spacer()
                Button("取消") { model.showNewNoteSheet = false }
                    .keyboardShortcut(.cancelAction)
                Button("创建并打开") {
                    guard !creating else { return }
                    creating = true
                    Task {
                        await model.createNote(title: title, body: bodyText)
                        creating = false
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(creating || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(22)
        .frame(width: 440)
        .onAppear { focused = true }
    }
}
