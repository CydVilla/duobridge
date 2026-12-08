import Foundation

/// The device a request is for, as DuoBridge names it: a phone's config label ("duo"), never its
/// own name; a simulator's name.
public struct DeviceInfo: Equatable, Sendable {
    public var label: String
    public var foldable: Bool
    public var simulator: Bool

    public init(label: String, foldable: Bool, simulator: Bool) {
        self.label = label
        self.foldable = foldable
        self.simulator = simulator
    }

    /// "iPhone Duo", "iPhone", "iPhone Duo simulator", "iPhone simulator".
    public var model: String {
        (foldable ? "iPhone Duo" : "iPhone") + (simulator ? " simulator" : "")
    }
}

/// One line of DuoBridge's request-window feed (src/device/request-window.ts). Unknown fields are
/// ignored and an unknown type is dropped, so DuoBridge may add either.
public enum Event: Equatable, Sendable {
    case ask(Ask)
    case reask(id: String, n: Int, at: Date, text: String)
    case banner(id: String, n: Int, at: Date, state: String)
    case done(id: String, n: Int, at: Date, text: String, state: String)
    case blocked(id: String, n: Int, at: Date, text: String, timedOut: Bool)
    case info(at: Date, text: String)
    /// Only for the replay's screenshots (honoured when the window was started with --snapshots).
    case snapshot(name: String, progress: Double?)

    public struct Ask: Equatable, Sendable {
        public var id: String
        public var n: Int
        public var at: Date
        public var pid: Int32?
        public var text: String
        public var kind: String?
        public var angle: Double?
        public var device: DeviceInfo?
        public var timeoutS: Double?
        public var quiet: Bool

        public init(id: String, n: Int, at: Date, pid: Int32? = nil, text: String, kind: String? = nil, angle: Double? = nil,
                    device: DeviceInfo? = nil, timeoutS: Double? = nil, quiet: Bool = false) {
            self.id = id; self.n = n; self.at = at; self.pid = pid; self.text = text; self.kind = kind
            self.angle = angle; self.device = device; self.timeoutS = timeoutS; self.quiet = quiet
        }
    }

    public var at: Date? {
        switch self {
        case .ask(let a): a.at
        case .reask(_, _, let at, _), .banner(_, _, let at, _), .done(_, _, let at, _, _), .blocked(_, _, let at, _, _), .info(let at, _): at
        case .snapshot: nil
        }
    }

    /// The process that asked, where the line says (for a request whose process ended without an answer).
    public var pid: Int32? {
        if case .ask(let a) = self { return a.pid }
        return nil
    }

    /// Parses one line; nil for a blank, malformed or unknown one.
    public static func parse(_ line: some StringProtocol) -> Event? {
        guard let data = String(line).data(using: .utf8),
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let t = o["t"] as? String else { return nil }
        let text = o["text"] as? String ?? ""
        let at = (o["at"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) } ?? Date()
        if t == "info" { return text.isEmpty ? nil : .info(at: at, text: text) }
        if t == "snapshot" { return .snapshot(name: o["name"] as? String ?? "snapshot", progress: (o["progress"] as? NSNumber)?.doubleValue) }
        guard let id = o["id"] as? String, !id.isEmpty, let n = (o["n"] as? NSNumber)?.intValue else { return nil }
        switch t {
        case "ask":
            var device: DeviceInfo?
            if let d = o["device"] as? [String: Any], let label = d["label"] as? String {
                device = DeviceInfo(label: label, foldable: d["foldable"] as? Bool ?? false, simulator: d["simulator"] as? Bool ?? false)
            }
            return .ask(Ask(id: id, n: n, at: at, pid: (o["pid"] as? NSNumber)?.int32Value, text: text, kind: o["kind"] as? String,
                            angle: (o["angle"] as? NSNumber)?.doubleValue, device: device,
                            timeoutS: (o["timeoutS"] as? NSNumber)?.doubleValue, quiet: o["quiet"] as? Bool ?? false))
        case "reask": return .reask(id: id, n: n, at: at, text: text)
        case "banner": return .banner(id: id, n: n, at: at, state: o["state"] as? String ?? "posted")
        case "done": return .done(id: id, n: n, at: at, text: text, state: o["state"] as? String ?? "done")
        case "blocked": return .blocked(id: id, n: n, at: at, text: text, timedOut: o["timedOut"] as? Bool ?? false)
        default: return nil
        }
    }
}

/// Splits appended bytes into whole lines, keeping a line that hasn't ended yet for the next read.
public struct LineSplitter: Sendable {
    private var pending = Data()

    public init() {}

    public mutating func feed(_ data: Data) -> [String] {
        pending.append(data)
        var lines: [String] = []
        while let nl = pending.firstIndex(of: 0x0A) {
            let line = pending[pending.startIndex..<nl]
            pending = Data(pending[pending.index(after: nl)...])
            if let s = String(data: line, encoding: .utf8), !s.isEmpty { lines.append(s) }
        }
        return lines
    }

    public mutating func reset() { pending = Data() }
}

/// Reads a feed file from where it last stopped. A file that got shorter (DuoBridge started it
/// again) is read from the start; lines read twice are harmless (the board ignores duplicates).
public final class FeedReader {
    public let url: URL
    private var offset: UInt64 = 0
    private var splitter = LineSplitter()

    public init(url: URL) { self.url = url }

    public func readNew() -> [String] {
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            offset = 0
            splitter.reset()
            return []
        }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        if size < offset {
            offset = 0
            splitter.reset()
        }
        guard size > offset else { return [] }
        try? handle.seek(toOffset: offset)
        let data = (try? handle.read(upToCount: Int(size - offset))) ?? Data()
        offset += UInt64(data.count)
        return splitter.feed(data)
    }
}
