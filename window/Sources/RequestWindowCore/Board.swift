import Foundation

/// Where a request stands, from DuoBridge's own events (and, for one DuoBridge never closed, the
/// window's own two checks: its process ended, or its time ran out long ago).
public enum Phase: String, Sendable {
    case asked
    /// The banner went up on the phone (the runner, or a test's helper, said so).
    case onPhone
    case done
    /// Seen only in part (an unfold seen as opened, flatness unread; or the person's word alone).
    case partly
    case blocked
    case timedOut
    /// The process that asked ended without saying how the request ended.
    case abandoned

    public var isOpen: Bool { self == .asked || self == .onPhone }

    public var label: String {
        switch self {
        case .asked: "Asked"
        case .onPhone: "On the phone"
        case .done: "Done"
        case .partly: "Partly confirmed"
        case .blocked: "Blocked"
        case .timedOut: "Timed out"
        case .abandoned: "Ended without an answer"
        }
    }
}

public struct Request: Identifiable, Equatable, Sendable {
    public let id: String
    public var n: Int
    /// The request's words; empty while only a later line has been read.
    public var text: String
    /// The latest clarification ("Turned, but the Duo is at 120°, not flat…").
    public var clarification: String?
    public var kind: StepKind
    public var angle: Double?
    public var device: DeviceInfo?
    public var askedAt: Date?
    public var timeoutS: Double?
    public var pid: Int32?
    public var quiet: Bool
    public var phase: Phase
    /// The banner on the phone as last reported: posted, seen, unconfirmed, failed, not-allowed.
    public var banner: String?
    /// The reading that confirmed it, or why it is blocked.
    public var outcome: String?
    public var endedAt: Date?

    public var figure: Figure {
        Figure.for(kind, foldable: device?.foldable ?? false, angle: angle)
    }

    public var bannerLabel: String? {
        switch banner {
        case "posted": "Banner sent to the phone"
        case "seen": "Banner seen on the phone"
        case "unconfirmed": "Banner sent, unconfirmed"
        case "failed": "Banner failed; the Mac only"
        case "not-allowed": "Banner not allowed on the phone"
        default: nil
        }
    }
}

/// Every request of this window's session, keyed by DuoBridge's id. Lines may come twice (a file
/// read again) or out of order (a result before its request): a request never goes back from an
/// ending to open, the first ending wins, and repeating a line changes nothing.
public struct Board: Sendable {
    public private(set) var requests: [String: Request] = [:]
    /// Ids in the order first seen.
    public private(set) var order: [String] = []
    /// The latest INFO line, with when it came.
    public private(set) var note: (text: String, at: Date)?
    /// Kept in the history at most.
    public var limit = 50

    public init() {}

    /// Open requests, oldest first.
    public var open: [Request] { order.compactMap { requests[$0] }.filter { $0.phase.isOpen } }
    /// Ended requests, newest first.
    public var history: [Request] { order.reversed().compactMap { requests[$0] }.filter { !$0.phase.isOpen } }

    public mutating func clearHistory() {
        for id in order where !(requests[id]?.phase.isOpen ?? false) { requests[id] = nil }
        order.removeAll { requests[$0] == nil }
        note = nil
    }

    /// Applies one line. True when the window should come forward: a new open request, or a
    /// clarification of one, that wasn't asked quietly.
    @discardableResult
    public mutating func apply(_ event: Event) -> Bool {
        switch event {
        case .ask(let a):
            let isNew = requests[a.id] == nil
            var r = requests[a.id] ?? placeholder(id: a.id, n: a.n)
            r.n = a.n
            r.text = a.text
            r.kind = StepKind.resolve(kind: a.kind)
            r.angle = a.angle
            r.device = a.device ?? r.device
            r.askedAt = a.at
            r.timeoutS = a.timeoutS
            r.pid = a.pid
            r.quiet = a.quiet
            store(r)
            return isNew && r.phase.isOpen && !a.quiet
        case .reask(let id, let n, _, let text):
            var r = requests[id] ?? placeholder(id: id, n: n)
            guard r.phase.isOpen, r.clarification != text, r.text != text else { return false }
            r.clarification = text
            store(r)
            return !r.quiet
        case .banner(let id, let n, _, let state):
            var r = requests[id] ?? placeholder(id: id, n: n)
            // "seen" is the strongest word for the banner; a later "posted" (a reminder) keeps it.
            if r.banner != "seen" { r.banner = state }
            if r.phase == .asked && (state == "posted" || state == "seen") { r.phase = .onPhone }
            store(r)
        case .done(let id, let n, let at, let text, let state):
            end(id: id, n: n, at: at, text: text, phase: state == "done" ? .done : .partly)
        case .blocked(let id, let n, let at, let text, let timedOut):
            end(id: id, n: n, at: at, text: text, phase: timedOut ? .timedOut : .blocked)
        case .info(let at, let text):
            note = (text, at)
        case .snapshot:
            break
        }
        return false
    }

    /// The window's own two checks on requests DuoBridge left open: the asking process is gone
    /// (`alive` says whether a pid still runs), or the request is a minute past its own time limit.
    public mutating func tick(now: Date, alive: (Int32) -> Bool) {
        for id in order {
            guard var r = requests[id], r.phase.isOpen else { continue }
            if let pid = r.pid, !alive(pid) {
                r.phase = .abandoned
                r.outcome = "DuoBridge stopped before the request ended"
                r.endedAt = now
            } else if let asked = r.askedAt, let limit = r.timeoutS, now.timeIntervalSince(asked) > limit + 60 {
                r.phase = .timedOut
                r.outcome = "no word from DuoBridge a minute after its \(Int(limit)) s limit"
                r.endedAt = now
            } else {
                continue
            }
            requests[id] = r
        }
    }

    private func placeholder(id: String, n: Int) -> Request {
        Request(id: id, n: n, text: "", clarification: nil, kind: .other, angle: nil, device: nil, askedAt: nil, timeoutS: nil, pid: nil,
                quiet: false, phase: .asked, banner: nil, outcome: nil, endedAt: nil)
    }

    private mutating func end(id: String, n: Int, at: Date, text: String, phase: Phase) {
        var r = requests[id] ?? placeholder(id: id, n: n)
        // The first ending wins; DuoBridge's own ending also replaces the window's guess.
        guard r.phase.isOpen || r.phase == .abandoned || (r.phase == .timedOut && r.outcome?.hasPrefix("no word from DuoBridge") == true) else { return }
        r.phase = phase
        r.outcome = text
        r.endedAt = at
        store(r)
    }

    private mutating func store(_ r: Request) {
        if requests[r.id] == nil { order.append(r.id) }
        requests[r.id] = r
        // The oldest ended requests leave the history first; open ones always stay.
        while order.count > limit, let oldest = order.first(where: { !(requests[$0]?.phase.isOpen ?? true) }) {
            requests[oldest] = nil
            order.removeAll { $0 == oldest }
        }
    }
}
