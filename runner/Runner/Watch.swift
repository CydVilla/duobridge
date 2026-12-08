import Foundation

/// The runner's calls into SpringBoard. SpringBoard answers XCTest's queries from another process,
/// and a query can't be cancelled from inside, so each one runs inside a watched section (see
/// `outside`). The server's watchdog, on the network queue, finds a section that has run past
/// `deadline`, answers the command it belongs to with `runner-stuck` (what was being checked, and
/// whether the command had begun to act), and ends the runner with `exitCode`; the host starts a
/// new one at once. Should the query return after that, the main thread stops where it is, so
/// nothing more is done or read: a command stuck before it acted has done nothing.
final class Watch: @unchecked Sendable {
    static let shared = Watch()
    /// A SpringBoard query takes about 0.1 s, also on a loaded Mac (iOS 27.1 Duo simulator at a
    /// load of 250, 2026-11-17); 15 s is far past anything that still answers.
    static let deadline: TimeInterval = 15
    /// The runner's exit code when it ends itself for a stuck query (70 is a command past its
    /// 15-minute deadline).
    static let exitCode: Int32 = 71

    struct Stuck: Sendable {
        let what: String
        let command: String
        let seconds: Int
        /// Whether the command had begun to act (a touch sent, an alert's button tapped).
        let acted: Bool
    }

    private let lock = NSLock()
    private var command = ""
    private var acted = false
    private var depth = 0
    private var open: (what: String, since: Date)?
    private var abandoned = false

    /// Each command starts with nothing done.
    func startCommand(_ name: String) {
        lock.withLock {
            command = name
            acted = false
        }
    }

    /// Right before a command touches anything: a stall after this may have had an effect.
    func acting() {
        lock.withLock { acted = true }
    }

    var currentCommand: String {
        lock.withLock { command }
    }

    /// The open section and how long it has run, for `health`.
    var section: (what: String, ms: Int)? {
        lock.withLock { open.map { ($0.what, milliseconds(since: $0.since)) } }
    }

    fileprivate func begin(_ what: String) {
        lock.withLock {
            if depth == 0 { open = (what, Date()) }
            depth += 1
        }
    }

    /// False once the watchdog has given up on this section: the caller must not go on.
    fileprivate func end() -> Bool {
        lock.withLock {
            depth = max(depth - 1, 0)
            if depth == 0 { open = nil }
            return !abandoned
        }
    }

    /// The open section if it has run past the deadline, claimed: from here on the main thread
    /// stops at the end of that section and the runner is ending.
    func overdue(now: Date = Date()) -> Stuck? {
        lock.withLock {
            guard !abandoned, let open, now.timeIntervalSince(open.since) > Watch.deadline else { return nil }
            abandoned = true
            return Stuck(what: open.what, command: command, seconds: Int(Watch.deadline), acted: acted)
        }
    }
}

/// Runs `body`, an XCTest query against SpringBoard, inside a watched section. `what` names it in
/// words for a person ("the check for a system alert"). Sections may nest; the outermost names it.
@MainActor
func outside<T>(_ what: String, _ body: () throws -> T) rethrows -> T {
    Watch.shared.begin(what)
    defer {
        if !Watch.shared.end() {
            // The watchdog has answered for this command and is ending the runner.
            while true { Thread.sleep(forTimeInterval: 60) }
        }
    }
    #if DEBUG && targetEnvironment(simulator)
    E2EStall.inside(what)
    #endif
    return try body()
}

#if DEBUG && targetEnvironment(simulator)
/// Tests only (scripts/e2e-faults.mjs F8; DUOBRIDGE_E2E=1, Debug simulator builds, never a device
/// build): the next command named `command` stalls for `seconds` inside its first watched section
/// whose name contains `section` (a real SpringBoard query), or, without `section`, inside a
/// stand-in section at the command's start; or, with `notices`, the next call into the
/// notification service stalls on its own queue.
@MainActor
enum E2EStall {
    private struct Armed {
        var command: String?
        var section: String?
        var notices: Bool
        var seconds: TimeInterval
    }

    private static var armed: Armed?

    static func arm(command: String?, section: String?, notices: Bool, seconds: TimeInterval) {
        armed = Armed(command: command, section: section, notices: notices, seconds: min(max(seconds, 1), 600))
    }

    /// Inside a real section: stalls when this is the armed command's armed section.
    static func inside(_ what: String) {
        guard let a = armed, !a.notices, let section = a.section, a.command == Watch.shared.currentCommand,
              what.localizedCaseInsensitiveContains(section) else { return }
        armed = nil
        Thread.sleep(forTimeInterval: a.seconds)
    }

    /// At a command's start: stalls inside a stand-in section when armed without a section.
    static func atStart(_ command: String) {
        guard let a = armed, !a.notices, a.section == nil, a.command == command else { return }
        armed = nil
        outside("a stand-in for a SpringBoard query (a test hang in \(command))") {
            Thread.sleep(forTimeInterval: a.seconds)
        }
    }

    /// How long the next call into the notification service should stall (0: not armed).
    static func takeNotices() -> TimeInterval {
        guard let a = armed, a.notices else { return 0 }
        armed = nil
        return a.seconds
    }
}
#endif
