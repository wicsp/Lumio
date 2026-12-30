import AppKit
import SwiftUI

/// Orca-inspired translucent macOS left navigation rail with Hub status, expandable Desk tree,
/// and quick workspace actions.
struct WorkspaceSidebar: View {
    @ObservedObject var model: WorkspaceModel
    @State private var expanded: Set<String> = []

    var body: some View {
        VStack(spacing: 0) {
            // Top bar aligned with macOS traffic lights (traffic lights sit in leading ~74pt)
            HStack(spacing: 6) {
                Spacer(minLength: 74)
                ToolbarIconButton(
                    systemImage: "square.grid.2x2",
                    help: "书桌总览 ⌘⇧O",
                    active: model.overview
                ) {
                    withAnimation(.easeOut(duration: 0.16)) { model.overview.toggle() }
                }
                ToolbarIconButton(
                    systemImage: "sidebar.left",
                    help: "收起侧栏 ⌘\\"
                ) {
                    withAnimation(.easeOut(duration: 0.18)) { model.session.sidebar = false }
                }
            }
            .padding(.horizontal, 10)
            .frame(height: WorkspaceTheme.topBarHeight)

            // Hub Connection & Sync Pill
            hubStatusPill
                .padding(.horizontal, 12)
                .padding(.top, 4)
                .padding(.bottom, 10)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 16) {
                    // Quick Command / Search trigger
                    quickSearchTrigger

                    // Phase 3 & Feature 4: Primary Workspace Views
                    VStack(spacing: 2) {
                        inboxEntryRow
                        sidebarNavRow(
                            title: "任务",
                            icon: "checklist",
                            active: model.showTasks,
                            badge: model.openHumanTaskCount,
                            badgeAccent: WorkspaceTheme.accent,
                            help: "数据库任务 ⌘⇧T"
                        ) {
                            withAnimation(.easeOut(duration: 0.16)) {
                                if model.showTasks { model.clearSecondaryViews() } else { model.showView("tasks") }
                            }
                        }
                        sidebarNavRow(
                            title: "日程与待办",
                            icon: "calendar",
                            active: model.showPersonal,
                            badge: model.openPersonalTodoCount,
                            badgeAccent: WorkspaceTheme.accent,
                            help: "个人日程与待办 ⌘⇧P"
                        ) {
                            withAnimation(.easeOut(duration: 0.16)) {
                                if model.showPersonal { model.clearSecondaryViews() } else { model.showView("personal") }
                            }
                        }
                    }

                    // Desks Section
                    desksSection

                    // Phase 3: Execution, Active Readings & Runtimes
                    if !model.runtimes.isEmpty || !model.activeReadings.isEmpty || !model.session.outbox.isEmpty || model.messages.contains(where: { $0.status == "running" }) {
                        executionAndDevicesSection
                    }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 14)
            }

            Divider().opacity(0.45)

            // Footer utility bar
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "sun.horizon.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(WorkspaceTheme.accent)
                    Text("Lumio")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if let synced = model.synced, !model.offline {
                    Text(synced.formatted(date: .omitted, time: .shortened))
                        .font(.system(size: 10.5).monospacedDigit())
                        .foregroundStyle(.tertiary)
                        .help("最近同步时间")
                }
                ToolbarIconButton(
                    systemImage: "arrow.clockwise",
                    help: "刷新 ⌘R",
                    size: 24
                ) {
                    Task { await model.refresh() }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(VisualEffectView(material: .sidebar, blendingMode: .behindWindow))
        .onAppear {
            if !model.session.selected.isEmpty { expanded.insert(model.session.selected) }
        }
        .onChange(of: model.session.selected) { _, next in
            if !next.isEmpty { expanded.insert(next) }
        }
    }

    private var hubStatusPill: some View {
        HStack(spacing: 7) {
            Circle()
                .fill(model.offline ? WorkspaceTheme.approval : WorkspaceTheme.success)
                .frame(width: 7, height: 7)
            Text(model.offline ? "离线阅读" : model.hubHostLabel)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(.primary.opacity(0.85))
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 4)
            if !model.runtimes.isEmpty {
                Text("\(model.onlineRuntimeCount)/\(model.runtimes.count) 机")
                    .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(.secondary)
            } else {
                Text("\(model.desks.count) 桌")
                    .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.primary.opacity(0.045))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75)
        )
    }

    private var quickSearchTrigger: some View {
        Button {
            model.query = ""
            model.search = true
        } label: {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                Text("搜索笔记与书桌…")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                Spacer()
                Text("⌘K")
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private var desksSection: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text("书桌")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .textCase(.uppercase)
                Spacer()
                Button { model.showNewDeskSheet = true } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 18, height: 18)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("新建书桌")
                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        if model.overview { model.clearSecondaryViews() } else { model.showView("overview") }
                    }
                } label: {
                    Text(model.overview ? "返回" : "总览")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(WorkspaceTheme.accent)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 3)

            ForEach(model.desks) { desk in
                DeskTreeRow(
                    desk: desk,
                    isSelected: model.isCenterShowingDesk && model.session.selected == desk.id,
                    isExpanded: expanded.contains(desk.id),
                    papers: model.visibleRefs(for: desk.id),
                    focusedPaperID: model.session.focused[desk.id],
                    hasDraft: !(model.session.drafts[desk.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
                    onSelectDesk: { model.visit(desk.id) },
                    onToggleExpand: {
                        withAnimation(.easeOut(duration: 0.15)) {
                            if expanded.contains(desk.id) { expanded.remove(desk.id) }
                            else { expanded.insert(desk.id) }
                        }
                    },
                    onSelectPaper: { paperID in
                        model.visitPaper(deskID: desk.id, paperID: paperID)
                    }
                )
                .contextMenu {
                    if desk.id != "free" {
                        Button(role: .destructive) {
                            Task { await model.closeDesk(desk.id) }
                        } label: {
                            Label("关闭书桌", systemImage: "xmark.circle")
                        }
                    }
                }
            }
        }
    }

    private var inboxEntryRow: some View {
        sidebarNavRow(
            title: "待处理",
            icon: model.proposals.isEmpty ? "tray" : "tray.full.fill",
            active: model.inbox,
            badge: model.inboxCount,
            badgeAccent: model.proposals.isEmpty ? WorkspaceTheme.accent : WorkspaceTheme.approval,
            help: "Agent 收件箱（审批与后台精读） ⌘⇧I"
        ) {
            withAnimation(.easeOut(duration: 0.16)) {
                if model.inbox { model.clearSecondaryViews() } else { model.showView("inbox") }
            }
        }
    }

    private func sidebarNavRow(
        title: String,
        icon: String,
        active: Bool,
        badge: Int,
        badgeAccent: Color,
        help: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(active ? WorkspaceTheme.accent : (badge > 0 ? badgeAccent : Color.secondary))
                    .frame(width: 16)
                Text(title)
                    .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                    .foregroundStyle(active ? Color.primary : Color.primary.opacity(0.85))
                Spacer()
                if badge > 0 {
                    Text("\(badge)")
                        .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                        .foregroundStyle(badgeAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(badgeAccent.opacity(0.15), in: Capsule())
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(active ? WorkspaceTheme.accentSoft : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .help(help)
    }

    private var executionAndDevicesSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("运行与设备")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)

            if !model.session.outbox.isEmpty || model.messages.contains(where: { $0.status == "running" }) {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.mini)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(model.sending != nil ? "Lumio 正在回复…" : "同步待发送消息")
                            .font(.system(size: 11.5, weight: .medium))
                        if !model.session.outbox.isEmpty {
                            Text("\(model.session.outbox.count) 条在途")
                                .font(.system(size: 10).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(WorkspaceTheme.accentSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .onTapGesture {
                    if !model.session.discussion { model.session.discussion = true }
                }
            }

            ForEach(model.activeReadings.prefix(2)) { reading in
                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        model.overview = false
                        model.editingNoteID = nil
                        model.inbox = true
                    }
                } label: {
                    HStack(spacing: 7) {
                        ProgressView().controlSize(.mini)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(reading.question)
                                .font(.system(size: 11.5, weight: .medium))
                                .lineLimit(1)
                            Text("\(reading.runtime) · 后台精读")
                                .font(.system(size: 10))
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
            }

            ForEach(model.runtimes) { runtime in
                HStack(spacing: 7) {
                    Circle()
                        .fill(runtime.online ? WorkspaceTheme.success : Color.secondary.opacity(0.35))
                        .frame(width: 6.5, height: 6.5)
                    Text(runtime.name)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(runtime.online ? Color.primary.opacity(0.88) : Color.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    let engineSummary = runtime.engines.map(\.name).prefix(2).joined(separator: "·")
                    if !engineSummary.isEmpty {
                        Text(engineSummary)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
            }
        }
    }
}

private struct DeskTreeRow: View {
    let desk: WorkDesk
    let isSelected: Bool
    let isExpanded: Bool
    let papers: [WorkRef]
    let focusedPaperID: String?
    let hasDraft: Bool
    let onSelectDesk: () -> Void
    let onToggleExpand: () -> Void
    let onSelectPaper: (String) -> Void
    @State private var hovered = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
                Button(action: onToggleExpand) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .frame(width: 16, height: 16)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button(action: onSelectDesk) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(isSelected ? WorkspaceTheme.accent : Color.secondary.opacity(0.32))
                            .frame(width: 6, height: 6)
                        Text(desk.title)
                            .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                            .foregroundStyle(isSelected ? Color.primary : Color.primary.opacity(0.82))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        if hasDraft {
                            Image(systemName: "pencil.line")
                                .font(.system(size: 9.5))
                                .foregroundStyle(WorkspaceTheme.approval)
                                .help("有未发送草稿")
                        }
                        if !papers.isEmpty {
                            Text("\(papers.count)")
                                .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                                .foregroundStyle(isSelected ? WorkspaceTheme.accent : Color.secondary.opacity(0.75))
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 5.5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isSelected ? WorkspaceTheme.accentSoft : (hovered ? WorkspaceTheme.hoverFill : Color.clear))
            )
            .onHover { hovered = $0 }

            if isExpanded && !papers.isEmpty {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(papers) { paper in
                        PaperTreeRow(
                            title: paper.title,
                            isFocused: isSelected && focusedPaperID == paper.id,
                            action: { onSelectPaper(paper.id) }
                        )
                    }
                }
                .padding(.leading, 18)
                .padding(.vertical, 1)
            }
        }
    }
}

private struct PaperTreeRow: View {
    let title: String
    let isFocused: Bool
    let action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                RoundedRectangle(cornerRadius: 1)
                    .fill(isFocused ? WorkspaceTheme.accent : Color.clear)
                    .frame(width: 2, height: 12)
                Image(systemName: "doc.text")
                    .font(.system(size: 10.5))
                    .foregroundStyle(isFocused ? WorkspaceTheme.accent : Color.secondary.opacity(0.7))
                Text(title)
                    .font(.system(size: 12, weight: isFocused ? .medium : .regular))
                    .foregroundStyle(isFocused ? Color.primary : Color.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isFocused ? Color.primary.opacity(0.055) : (hovered ? WorkspaceTheme.hoverFill : Color.clear))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }
}
