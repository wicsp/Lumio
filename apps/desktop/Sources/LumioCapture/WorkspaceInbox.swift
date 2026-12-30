import SwiftUI

/// Phase 3: Mira-inspired Agent Inbox combining High-Privilege Approval Choice-Cards
/// and Background Readings Delivery Feed.
struct WorkspaceInboxView: View {
    @ObservedObject var model: WorkspaceModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                // Header
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text("Agent 收件箱")
                        .font(.system(size: 20, weight: .semibold))
                    if model.inboxCount > 0 {
                        Text("\(model.inboxCount) 项待处理")
                            .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(WorkspaceTheme.approval)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(WorkspaceTheme.approval.opacity(0.14), in: Capsule())
                    }
                    Spacer()
                    Button {
                        Task { await model.refreshOperations() }
                    } label: {
                        Label("刷新", systemImage: "arrow.clockwise")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }

                // Section 1: High-Privilege Approval Choice-Cards
                VStack(alignment: .leading, spacing: 10) {
                    sectionHeader(title: "需要你批准", count: model.proposals.count, accent: WorkspaceTheme.approval)
                    if model.proposals.isEmpty {
                        emptyCard(icon: "checkmark.shield", text: "目前没有等待审批的高权限操作或任务提议")
                    } else {
                        ForEach(model.proposals) { proposal in
                            ApprovalChoiceCard(
                                proposal: proposal,
                                busy: model.decidingProposals.contains(proposal.id),
                                onApprove: { Task { await model.decideProposal(proposal.id, accept: true) } },
                                onReject: { Task { await model.decideProposal(proposal.id, accept: false) } }
                            )
                        }
                    }
                }

                // Section 2: Background Readings Feed
                VStack(alignment: .leading, spacing: 10) {
                    sectionHeader(title: "后台精读与交付", count: model.readings.count, accent: WorkspaceTheme.accent)
                    if model.readings.isEmpty {
                        emptyCard(icon: "books.vertical", text: "暂无进行中或最近完成的后台精读记录")
                    } else {
                        ForEach(model.readings) { item in
                            ReadingReceiptCard(
                                item: item,
                                onToggleNotify: { Task { await model.toggleReadingNotify(item) } },
                                onAck: { Task { await model.ackReading(item) } },
                                onCancel: { Task { await model.cancelReading(item) } },
                                onOpenSource: { sourceID in model.openReadingSource(sourceID) }
                            )
                        }
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 820, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    private func sectionHeader(title: String, count: Int, accent: Color) -> some View {
        HStack(spacing: 7) {
            Text(title)
                .font(.system(size: 13.5, weight: .semibold))
            Text("\(count)")
                .font(.system(size: 11, weight: .semibold).monospacedDigit())
                .foregroundStyle(count > 0 ? accent : .secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background((count > 0 ? accent.opacity(0.13) : Color.primary.opacity(0.055)), in: Capsule())
        }
    }

    private func emptyCard(icon: String, text: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 15))
                .foregroundStyle(.tertiary)
            Text(text)
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
            Spacer()
        }
        .padding(16)
        .background(WorkspaceTheme.paperDim, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous)
                .stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75)
        )
    }
}

/// Mira-style Choice-Card displaying all 4 required approval fields (argv/op, runtime, job, reason).
struct ApprovalChoiceCard: View {
    let proposal: WorkProposal
    let busy: Bool
    let onApprove: () -> Void
    let onReject: () -> Void
    var compact: Bool = false

    var body: some View {
        HStack(spacing: 0) {
            // Amber left indicator bar
            RoundedRectangle(cornerRadius: 2)
                .fill(WorkspaceTheme.approval)
                .frame(width: 3.5)
                .padding(.vertical, 10)
                .padding(.leading, 8)

            VStack(alignment: .leading, spacing: compact ? 8 : 10) {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(WorkspaceTheme.approval)
                    Text(proposal.summary)
                        .font(.system(size: compact ? 12.5 : 13.5, weight: .semibold))
                        .lineLimit(1)
                    Spacer()
                    if let runtime = proposal.runtime {
                        Text(runtime)
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.primary.opacity(0.055), in: Capsule())
                    }
                }

                if let command = proposal.command {
                    Text(command)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.primary.opacity(0.9))
                        .textSelection(.enabled)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(WorkspaceTheme.codeBlock, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                Text(proposal.reason)
                    .font(.system(size: compact ? 12 : 13))
                    .foregroundStyle(.secondary)
                    .lineLimit(compact ? 3 : 8)

                HStack(spacing: 8) {
                    if let job = proposal.job {
                        Text(job)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                    }
                    Spacer()
                    Button(action: onReject) {
                        Text("拒绝")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(WorkspaceTheme.danger)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5.5)
                            .background(WorkspaceTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)

                    Button(action: onApprove) {
                        HStack(spacing: 5) {
                            if busy { ProgressView().controlSize(.mini) }
                            Text("批准并执行")
                        }
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 5.5)
                        .background(WorkspaceTheme.accent, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, compact ? 10 : 14)
        }
        .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous)
                .stroke(WorkspaceTheme.approval.opacity(0.32), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.05), radius: 10, y: 3)
    }
}

/// Background reading status & delivery card.
struct ReadingReceiptCard: View {
    let item: WorkReadingItem
    let onToggleNotify: () -> Void
    let onAck: () -> Void
    let onCancel: () -> Void
    let onOpenSource: (String) -> Void
    @State private var expanded = false

    private var statusColor: Color {
        switch item.status {
        case "done": return WorkspaceTheme.success
        case "failed", "unknown", "unavailable": return WorkspaceTheme.danger
        case "cancelled", "cancelling": return .secondary
        default: return WorkspaceTheme.accent
        }
    }

    private var statusLabel: String {
        switch item.status {
        case "done": return "已完成"
        case "running": return "精读中"
        case "queued": return item.waiting == "offline" ? "等待设备上线" : (item.waiting == "capacity" ? "排队中" : "已排队")
        case "cancelling": return "取消中"
        case "cancelled": return "已取消"
        case "failed": return "失败"
        case "unknown": return "需核实"
        default: return item.status
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if item.isActive {
                    ProgressView().controlSize(.mini)
                } else {
                    Circle().fill(statusColor).frame(width: 7, height: 7)
                }
                Text(statusLabel)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(statusColor)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(statusColor.opacity(0.12), in: Capsule())

                Text("\(item.runtime) · \(item.model)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                Spacer()

                if item.isUnread {
                    Text("未读")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(WorkspaceTheme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WorkspaceTheme.accentSoft, in: Capsule())
                }

                if item.isActive {
                    ToolbarIconButton(
                        systemImage: item.subscribed ? "bell.fill" : "bell",
                        help: item.subscribed ? "关闭完成提醒" : "开启完成提醒",
                        active: item.subscribed,
                        size: 24,
                        action: onToggleNotify
                    )
                    ToolbarIconButton(
                        systemImage: "stop.circle",
                        help: "取消精读",
                        size: 24,
                        action: onCancel
                    )
                }
            }

            Text(item.question)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(.primary)

            if let error = item.error {
                Text(error)
                    .font(.system(size: 12))
                    .foregroundStyle(WorkspaceTheme.danger)
            }

            if let report = item.report {
                VStack(alignment: .leading, spacing: 6) {
                    Text(report.answer)
                        .font(.system(size: 12.5))
                        .foregroundStyle(.primary.opacity(0.86))
                        .lineLimit(expanded ? nil : 4)
                        .textSelection(.enabled)

                    if expanded && !report.evidence.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(report.evidence.enumerated()), id: \.offset) { _, ev in
                                Button { onOpenSource(ev.source) } label: {
                                    HStack(alignment: .top, spacing: 6) {
                                        Image(systemName: "quote.opening")
                                            .font(.system(size: 9))
                                            .foregroundStyle(WorkspaceTheme.accent)
                                            .padding(.top, 3)
                                        Text(ev.quote)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(.secondary)
                                            .multilineTextAlignment(.leading)
                                    }
                                    .padding(8)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(WorkspaceTheme.codeBlock, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                ForEach(item.sources, id: \.self) { src in
                    Button { onOpenSource(src) } label: {
                        Label("铺上书桌", systemImage: "rectangle.stack.badge.plus")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(WorkspaceTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4.5)
                            .background(WorkspaceTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                if item.report != nil {
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) { expanded.toggle() }
                    } label: {
                        Text(expanded ? "收起报告" : "展开报告与依据")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }

                Spacer()

                if item.isUnread {
                    Button(action: onAck) {
                        Text("标为已读")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4.5)
                            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous)
                .stroke(item.isUnread ? WorkspaceTheme.borderFocused : WorkspaceTheme.borderSubtle, lineWidth: item.isUnread ? 1.2 : 1)
        )
    }
}
