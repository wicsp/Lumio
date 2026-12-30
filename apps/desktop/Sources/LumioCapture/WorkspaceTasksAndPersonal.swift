import SwiftUI

/// Feature 4: Database Tasks view grouped by Human Turn, Blocked (with prerequisite count, delegation disabled),
/// Agent Turn, and Completed.
struct WorkspaceTasksView: View {
    @ObservedObject var model: WorkspaceModel
    @State private var showCompleted = false

    private var humanTasks: [WorkTaskItem] { model.tasks.filter(\.isHumanTurn) }
    private var blockedTasks: [WorkTaskItem] { model.tasks.filter(\.isBlocked) }
    private var agentTasks: [WorkTaskItem] { model.tasks.filter(\.isAgentTurn) }
    private var doneTasks: [WorkTaskItem] { model.tasks.filter { !$0.isOpen } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text("任务")
                        .font(.system(size: 20, weight: .semibold))
                    if !humanTasks.isEmpty {
                        Text("\(humanTasks.count) 项轮到你")
                            .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(WorkspaceTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(WorkspaceTheme.accentSoft, in: Capsule())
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

                if model.tasks.isEmpty {
                    emptyRow(icon: "checklist", text: "目前没有可见的数据库任务")
                } else {
                    taskGroup(title: "轮到你处理", items: humanTasks, accent: WorkspaceTheme.accent)
                    if !blockedTasks.isEmpty {
                        taskGroup(title: "等待前置", items: blockedTasks, accent: WorkspaceTheme.approval)
                    }
                    if !agentTasks.isEmpty {
                        taskGroup(title: "Agent 执行中", items: agentTasks, accent: WorkspaceTheme.success)
                    }
                    if !doneTasks.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Button {
                                withAnimation(.easeOut(duration: 0.16)) { showCompleted.toggle() }
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: showCompleted ? "chevron.down" : "chevron.right")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.tertiary)
                                    Text("已完成 / 已结束")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                    Text("\(doneTasks.count)")
                                        .font(.system(size: 11).monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            .buttonStyle(.plain)

                            if showCompleted {
                                ForEach(doneTasks) { task in
                                    TaskRowCard(
                                        task: task,
                                        dispatching: model.dispatchingTasks.contains(task.id),
                                        onDispatch: { Task { await model.dispatchTask(task) } },
                                        onDiscuss: {
                                            model.draft = (model.draft.isEmpty ? "" : model.draft + "\n") + "关于任务「\(task.title)」(\(task.id))："
                                            model.session.discussion = true
                                        }
                                    )
                                }
                            }
                        }
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 840, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    @ViewBuilder
    private func taskGroup(title: String, items: [WorkTaskItem], accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                Text("\(items.count)")
                    .font(.system(size: 11, weight: .semibold).monospacedDigit())
                    .foregroundStyle(items.isEmpty ? .secondary : accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background((items.isEmpty ? Color.primary.opacity(0.05) : accent.opacity(0.13)), in: Capsule())
            }
            if items.isEmpty {
                emptyRow(icon: "checkmark.circle", text: "暂无需要你立即处理的任务")
            } else {
                ForEach(items) { task in
                    TaskRowCard(
                        task: task,
                        dispatching: model.dispatchingTasks.contains(task.id),
                        onDispatch: { Task { await model.dispatchTask(task) } },
                        onDiscuss: {
                            model.draft = (model.draft.isEmpty ? "" : model.draft + "\n") + "关于任务「\(task.title)」(\(task.id))："
                            model.session.discussion = true
                        }
                    )
                }
            }
        }
    }

    private func emptyRow(icon: String, text: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: icon).foregroundStyle(.tertiary)
            Text(text).font(.system(size: 13)).foregroundStyle(.secondary)
            Spacer()
        }
        .padding(14)
        .background(WorkspaceTheme.paperDim, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous).stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
    }
}

private struct TaskRowCard: View {
    let task: WorkTaskItem
    let dispatching: Bool
    let onDispatch: () -> Void
    let onDiscuss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle()
                    .fill(task.isBlocked ? WorkspaceTheme.approval : (task.isAgentTurn ? WorkspaceTheme.success : (task.isOpen ? WorkspaceTheme.accent : Color.secondary.opacity(0.4))))
                    .frame(width: 7, height: 7)
                Text(task.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(task.isOpen ? .primary : .secondary)
                    .lineLimit(2)
                Spacer()
                if task.isBlocked {
                    Text("\(task.blockedBy.count) 个前置未完成")
                        .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                        .foregroundStyle(WorkspaceTheme.approval)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(WorkspaceTheme.approval.opacity(0.14), in: Capsule())
                } else if task.isAgentTurn, let label = task.turnLabel {
                    Text(label)
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(WorkspaceTheme.success)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(WorkspaceTheme.success.opacity(0.12), in: Capsule())
                } else if !task.isOpen {
                    Text(task.outcome)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Color.primary.opacity(0.055), in: Capsule())
                }
            }

            if !task.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(task.description)
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }

            HStack(spacing: 8) {
                ForEach(task.tags.prefix(4), id: \.self) { tag in
                    Text("#\(tag)")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.primary.opacity(0.045), in: Capsule())
                }
                if let target = task.nextTarget, task.isHumanTurn {
                    Text("默认目标: \(target)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                Button(action: onDiscuss) {
                    Label("讨论", systemImage: "quote.bubble")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)

                if task.isOpen && !task.isAgentTurn {
                    Button(action: onDispatch) {
                        HStack(spacing: 4) {
                            if dispatching { ProgressView().controlSize(.mini) }
                            Image(systemName: "paperplane.fill")
                                .font(.system(size: 10))
                            Text("快速委派")
                        }
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(task.isBlocked ? Color.secondary : Color.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4.5)
                        .background(
                            task.isBlocked ? Color.primary.opacity(0.07) : WorkspaceTheme.accent,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(task.isBlocked || dispatching)
                    .help(task.isBlocked ? "存在未完成的前置任务，暂不可委派" : "委派给 Agent 执行")
                }
            }
        }
        .padding(14)
        .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: WorkspaceTheme.cardCornerRadius, style: .continuous)
                .stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75)
        )
    }
}

/// Feature 4: Personal Schedule (CalDAV Events), Interactive Todos, and Pending Personal Proposals.
struct WorkspacePersonalView: View {
    @ObservedObject var model: WorkspaceModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text("日程与待办")
                        .font(.system(size: 20, weight: .semibold))
                    if let snap = model.personal {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(snap.syncOK ? WorkspaceTheme.success : WorkspaceTheme.approval)
                                .frame(width: 6.5, height: 6.5)
                            Text(snap.syncOK ? snap.timezone : "日历同步异常")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.primary.opacity(0.05), in: Capsule())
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

                if let snap = model.personal {
                    // Pending personal proposals
                    if !snap.proposals.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("待确认个人日程/待办变更")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(WorkspaceTheme.approval)
                            ForEach(snap.proposals) { prop in
                                HStack(spacing: 10) {
                                    Image(systemName: "calendar.badge.exclamationmark")
                                        .foregroundStyle(WorkspaceTheme.approval)
                                    Text(prop.summary)
                                        .font(.system(size: 13, weight: .medium))
                                    Spacer()
                                    Button("拒绝") { Task { await model.decidePersonalProposal(prop.id, approve: false) } }
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(WorkspaceTheme.danger)
                                        .buttonStyle(.plain)
                                    Button("批准") { Task { await model.decidePersonalProposal(prop.id, approve: true) } }
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(WorkspaceTheme.accent, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                        .buttonStyle(.plain)
                                }
                                .padding(12)
                                .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(WorkspaceTheme.approval.opacity(0.32), lineWidth: 1))
                            }
                        }
                    }

                    // Events
                    VStack(alignment: .leading, spacing: 8) {
                        Text("日程")
                            .font(.system(size: 13.5, weight: .semibold))
                        if snap.events.isEmpty {
                            emptyBox("近期暂无日历日程")
                        } else {
                            ForEach(snap.events) { event in
                                HStack(spacing: 12) {
                                    Text(event.timeSummary)
                                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                                        .foregroundStyle(WorkspaceTheme.accent)
                                        .frame(width: 110, alignment: .leading)
                                    Text(event.title)
                                        .font(.system(size: 13.5, weight: .medium))
                                    Spacer()
                                    if event.isAllDay {
                                        Text("全天")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Color.primary.opacity(0.055), in: Capsule())
                                    }
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
                            }
                        }
                    }

                    // Todos
                    VStack(alignment: .leading, spacing: 8) {
                        Text("待办事项")
                            .font(.system(size: 13.5, weight: .semibold))
                        if snap.todos.isEmpty {
                            emptyBox("暂无个人待办")
                        } else {
                            ForEach(snap.todos) { todo in
                                HStack(spacing: 10) {
                                    Button {
                                        Task { await model.togglePersonalTodo(todo) }
                                    } label: {
                                        Image(systemName: todo.completed ? "checkmark.circle.fill" : "circle")
                                            .font(.system(size: 16))
                                            .foregroundStyle(todo.completed ? WorkspaceTheme.success : .secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(todo.readOnly || model.togglingTodos.contains(todo.id))

                                    Text(todo.title)
                                        .font(.system(size: 13.5))
                                        .strikethrough(todo.completed)
                                        .foregroundStyle(todo.completed ? .secondary : .primary)

                                    Spacer()

                                    if let due = todo.dueText {
                                        Text(due)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(WorkspaceTheme.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
                            }
                        }
                    }
                } else {
                    emptyBox("尚未配置个人日程与 CalDAV 连接（可在 Hub 个人设置中开启）")
                }
            }
            .padding(24)
            .frame(maxWidth: 820, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    private func emptyBox(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 13))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(WorkspaceTheme.paperDim, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(WorkspaceTheme.borderSubtle, lineWidth: 0.75))
    }
}
