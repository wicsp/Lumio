import Foundation
import Observation

/// Granular @Observable store for the right-hand shared discussion.
/// Isolates high-frequency streaming (`partial`) updates so the left sidebar and center desk never re-render.
@Observable
@MainActor
final class DiscussionStore {
    var conversation: String?
    var messages: [WorkMessage] = []
    var before: String?
    var partial = ""
    var sending: String?
    var loadingHistory = false
    var stoppingChat = false
    var toolCalls: [WorkToolCall] = []

    var activeTurnRequestID: String? {
        if let sending { return sending }
        return messages.last(where: { $0.role == "user" && $0.status == "running" })?.requestID
    }

    func reset() {
        conversation = nil
        messages = []
        before = nil
        partial = ""
        sending = nil
        toolCalls = []
    }
}

/// Granular @Observable store for background operations: approvals, readings feed, runtimes, tasks, and personal schedule.
@Observable
@MainActor
final class OperationsStore {
    var proposals: [WorkProposal] = []
    var readings: [WorkReadingItem] = []
    var runtimes: [WorkRuntime] = []
    var tasks: [WorkTaskItem] = []
    var personal: WorkPersonalSnapshot?
    var decidingProposals: Set<String> = []
    var dispatchingTasks: Set<String> = []
    var togglingTodos: Set<String> = []
    var readingRevision: String?

    var inboxCount: Int {
        proposals.count + readings.filter(\.isUnread).count
    }
    var activeReadings: [WorkReadingItem] {
        readings.filter(\.isActive)
    }
    var onlineRuntimeCount: Int {
        runtimes.filter(\.online).count
    }
    var openHumanTaskCount: Int {
        tasks.filter(\.isHumanTurn).count
    }
    var openPersonalTodoCount: Int {
        personal?.todos.filter { !$0.completed }.count ?? 0
    }

    func reset() {
        proposals = []
        readings = []
        runtimes = []
        tasks = []
        personal = nil
        readingRevision = nil
    }
}
