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
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        super.init()
        window.title = "Lumio"
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = NSHostingView(rootView: WorkspaceView(model: model))
        window.minSize = NSSize(width: 780, height: 510)
        if let screen = NSScreen.main {
            window.setContentSize(NSSize(width: min(1400, screen.visibleFrame.width * 0.93),
                                         height: min(940, screen.visibleFrame.height * 0.88)))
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
    @Environment(\.colorScheme) var scheme

    private var header: some View {
        HStack(spacing: 14) {
            Image(systemName: "sun.horizon.fill").font(.title2).foregroundStyle(Color.accentColor)
            Menu {
                ForEach(model.desks) { desk in
                    Button { model.visit(desk.id) } label: {
                        if model.session.selected == desk.id { Label(desk.title, systemImage: "checkmark") }
                        else { Text(desk.title) }
                    }
                }
            } label: {
                Text(model.desk?.title ?? "书桌").font(.system(size: 17, weight: .semibold))
                    .lineLimit(1).truncationMode(.middle)
            }.menuStyle(.borderlessButton).fixedSize(horizontal: false, vertical: true).frame(maxWidth: 300, alignment: .leading)
            if let i = model.desks.firstIndex(where: { $0.id == model.session.selected }) {
                Text("\(i + 1) / \(model.desks.count)").monospacedDigit().font(.callout).foregroundStyle(.secondary)
                Button { model.step(-1) } label: { Image(systemName: "chevron.up") }
                    .keyboardShortcut(.upArrow, modifiers: [.command, .option]).help("上一张书桌").disabled(i == 0)
                Button { model.step(1) } label: { Image(systemName: "chevron.down") }
                    .keyboardShortcut(.downArrow, modifiers: [.command, .option]).help("下一张书桌").disabled(i + 1 == model.desks.count)
            }
            Spacer(minLength: 0)
            if model.desk?.home != nil {
                Button { model.reopenHome() } label: { Image(systemName: "house") }.help("打开这张书桌的首页")
            }
            if model.canTogglePDF {
                Button(model.displayingSource ? "阅读 PDF" : "查看笔记") { model.toggleSource() }
            }
            Button { model.query = ""; model.search = true } label: { Image(systemName: "magnifyingglass") }
                .keyboardShortcut("k").help("搜索笔记 ⌘K")
            Button { Task { await model.refresh() } } label: { Image(systemName: "arrow.clockwise") }
                .keyboardShortcut("r").help("刷新 ⌘R")
            if !model.session.discussion {
                Button { model.session.discussion = true } label: { Image(systemName: "sidebar.right") }.help("展开讨论")
            }
        }
        .buttonStyle(.plain).font(.system(size: 14)).padding(.horizontal, 22).frame(height: 54)
    }

    var body: some View {
        HStack(spacing: 0) {
            VStack(spacing: 0) {
                header
                if let notice = model.notice {
                    HStack {
                        Text(notice).textSelection(.enabled)
                        Spacer()
                        Button("关闭") { model.notice = nil }
                    }.font(.callout).foregroundStyle(.secondary).padding(.horizontal, 22).padding(.bottom, 10)
                } else if model.offline, let synced = model.synced {
                    Label("离线阅读 · 最近同步 " + synced.formatted(date: .abbreviated, time: .shortened), systemImage: "icloud.slash")
                        .font(.caption).foregroundStyle(.secondary).padding(.bottom, 8)
                }
                if model.layout == nil && model.notice == nil {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if model.pages.isEmpty {
                    VStack(spacing: 15) {
                        Image(systemName: "books.vertical").font(.largeTitle).foregroundStyle(.secondary)
                        Text("桌上还没有打开的笔记").foregroundStyle(.secondary)
                        Button("搜索笔记   ⌘K") { model.query = ""; model.search = true }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    WorkspaceReader(deskID: model.session.selected, pages: model.pages, selectedID: model.focus,
                                    positions: $model.session.offsets, select: model.select,
                                    openLink: model.openLink, close: { model.session.close($0) }, switchDesk: model.step)
                        .padding(.horizontal, 14).padding(.bottom, 16)
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            if model.session.discussion {
                Divider()
                DiscussionColumn(model: model).frame(minWidth: 300, idealWidth: 355, maxWidth: 390)
            }
        }
        .background(scheme == .dark ? Color(nsColor: .windowBackgroundColor) : Color(red: 0.936, green: 0.936, blue: 0.922))
        .tint(Color(nsColor: WorkspaceMarkdown.accent))
        .sheet(isPresented: $model.search) { WorkspaceSearch(model: model) }
    }
}

private struct WorkspaceSearch: View {
    @ObservedObject var model: WorkspaceModel
    @FocusState var editing: Bool
    var body: some View {
        VStack(spacing: 12) {
            HStack {
                Image(systemName: "magnifyingglass")
                TextField("搜索笔记", text: $model.query)
                    .textFieldStyle(.plain).font(.title3).focused($editing)
                    .onSubmit { if let ref = model.results.first { model.open(ref) } }
                if model.searching { ProgressView().controlSize(.small) }
                Button("取消") { model.search = false }.keyboardShortcut(.cancelAction)
            }
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    ForEach(model.results) { ref in
                        Button { model.open(ref) } label: {
                            Label(ref.title, systemImage: "doc.text").lineLimit(2)
                                .frame(maxWidth: .infinity, alignment: .leading).padding(10).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                    if !model.searching && model.results.isEmpty {
                        Text(model.query.isEmpty ? "输入标题或关键词" : "没有找到匹配的笔记").foregroundStyle(.secondary)
                    }
                }
            }
        }.padding(22).frame(width: 530, height: 340)
            .task(id: model.query) { await model.find() }
            .onAppear { editing = true }
    }
}
