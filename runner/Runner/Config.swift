import Foundation

/// What the host hands the runner at launch. Nothing here can be changed by a request.
struct RunnerConfig: Sendable {
    static let version = "1"
    static let minimumTokenLength = 32

    /// Every request must carry this as `Authorization: Bearer <token>`.
    let token: [UInt8]
    let port: UInt16
    /// Addresses to bind: loopback on a simulator, the device's CoreDevice tunnel address on a phone.
    let listenHosts: [String]
    /// The only apps the runner may attach to, read or act on. The first is the default target.
    let allow: [String]
    /// The runner stops itself after this long without a command, so a forgotten session ends.
    let idleSeconds: TimeInterval
    /// A command running longer than this ends the runner (900 s; the end-to-end checks may
    /// shorten it, only with DUOBRIDGE_E2E=1).
    var commandDeadline: TimeInterval = 900
    /// The end-to-end checks' test-only commands are allowed (DUOBRIDGE_E2E=1; simulators only).
    var testHooks = false
    /// Processes besides the allowed apps whose screen may be read, by exact bundle id
    /// (`DUOBRIDGE_READ_THROUGH`, from the owner's config's `readThrough`; empty by default). Only
    /// `com.apple.SharingUIService`, the share sheet's own, is ever read (`ShareSheetProcess`).
    var readThrough: [String] = []

    struct Invalid: Error, CustomStringConvertible {
        let description: String
    }

    static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment) throws -> RunnerConfig {
        guard let token = env["DUOBRIDGE_TOKEN"], token.utf8.count >= minimumTokenLength else {
            throw Invalid(description: "DUOBRIDGE_TOKEN is missing or shorter than \(minimumTokenLength) characters")
        }
        guard let portText = env["DUOBRIDGE_PORT"], let port = UInt16(portText), port >= 1024 else {
            throw Invalid(description: "DUOBRIDGE_PORT must be a port number from 1024 to 65535")
        }
        let listen = list(env["DUOBRIDGE_LISTEN"] ?? "127.0.0.1")
        guard !listen.isEmpty, !listen.contains(where: { $0 == "0.0.0.0" || $0 == "::" || $0 == "*" }) else {
            throw Invalid(description: "DUOBRIDGE_LISTEN must name specific addresses, never all interfaces")
        }
        let allow = list(env["DUOBRIDGE_ALLOW"] ?? "")
        guard !allow.isEmpty else {
            throw Invalid(description: "DUOBRIDGE_ALLOW must name at least one bundle id")
        }
        if let never = allow.first(where: isNeverAutomated) {
            throw Invalid(description: "\(never) is never automated (Settings, Passwords, Wallet and SpringBoard can't be allowlisted); system alerts are reached through the alert command")
        }
        guard !allow.contains(where: { $0.contains("*") }) else {
            throw Invalid(description: "DUOBRIDGE_ALLOW takes exact bundle ids, no wildcard")
        }
        let readThrough = list(env["DUOBRIDGE_READ_THROUGH"] ?? "")
        guard !readThrough.contains(where: { $0.contains("*") }) else {
            throw Invalid(description: "DUOBRIDGE_READ_THROUGH takes exact bundle ids, no wildcard")
        }
        if let never = readThrough.first(where: isNeverAutomated) {
            throw Invalid(description: "\(never) is never read (Settings, Passwords, Wallet and SpringBoard can't be read through)")
        }
        let idle = TimeInterval(env["DUOBRIDGE_IDLE_SECONDS"] ?? "") ?? 1800
        var config = RunnerConfig(token: Array(token.utf8), port: port, listenHosts: listen, allow: allow, idleSeconds: max(idle, 30))
        config.readThrough = readThrough
        // Simulators only: a caller's TEST_RUNNER_DUOBRIDGE_E2E=1 reaches a phone's runner through
        // the host's environment, and on a phone the test hooks never apply.
        #if targetEnvironment(simulator)
        if env["DUOBRIDGE_E2E"] == "1" {
            config.testHooks = true
            if let deadline = TimeInterval(env["DUOBRIDGE_COMMAND_DEADLINE"] ?? "") { config.commandDeadline = max(deadline, 5) }
        }
        #endif
        return config
    }

    /// Apps no allowlist may name, by exact bundle id (compared ignoring case): one stray tap in
    /// them changes the phone's security or moves money, or leaves every app. Any other app,
    /// Apple's included, may be allowlisted once the owner's config lists it exactly (2026-11-28).
    /// The same list as `NEVER_AUTOMATED` in src/device/config.ts, which is the one to change;
    /// `npm test` fails when the two differ.
    static let neverAutomated: [String] = [
        "com.apple.Preferences",
        "com.apple.Passwords",
        "com.apple.Passbook",
        "com.apple.springboard",
    ]

    static func isNeverAutomated(_ bundleId: String) -> Bool {
        neverAutomated.contains { $0.lowercased() == bundleId.lowercased() }
    }

    private static func list(_ text: String) -> [String] {
        text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }
}

/// Compares in time that depends only on the expected token's length.
func constantTimeEqual(_ given: [UInt8], _ expected: [UInt8]) -> Bool {
    var difference = given.count == expected.count ? 0 : 1
    for i in 0..<expected.count {
        let byte = i < given.count ? given[i] : 0
        difference |= Int(byte ^ expected[i])
    }
    return difference == 0
}

/// Collects XCTest issues raised while a command runs; the command then replies with an error.
final class IssueSink: @unchecked Sendable {
    static let shared = IssueSink()
    private let lock = NSLock()
    private var issues: [String] = []

    func add(_ issue: String) {
        lock.withLock { issues.append(issue) }
    }

    func take() -> [String] {
        lock.withLock {
            let taken = issues
            issues = []
            return taken
        }
    }
}

/// Unbuffered, so xcodebuild's log shows it as it happens.
func log(_ message: String) {
    FileHandle.standardError.write(Data(("[duobridge] " + message + "\n").utf8))
}

/// A refusal or failure, returned to the host as `{"ok": false, "error": {code, message}}`.
struct RunnerError: Error {
    let status: Int
    let code: String
    let message: String
    /// Extra text fields for the reply, such as the current snapshot.
    var extra: [String: String] = [:]

    init(_ status: Int, _ code: String, _ message: String, extra: [String: String] = [:]) {
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra
    }

    static func badRequest(_ message: String) -> RunnerError {
        RunnerError(400, "bad-request", message)
    }
}

/// The JSON body of a command.
struct Args {
    let raw: [String: Any]

    init(_ body: Data) throws {
        if body.isEmpty {
            raw = [:]
            return
        }
        guard let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
            throw RunnerError.badRequest("The body must be a JSON object.")
        }
        raw = object
    }

    init(raw: [String: Any]) {
        self.raw = raw
    }

    func string(_ key: String) -> String? {
        raw[key] as? String
    }

    func requireString(_ key: String) throws -> String {
        guard let value = string(key), !value.isEmpty else { throw RunnerError.badRequest("\(key) is required.") }
        return value
    }

    func double(_ key: String) -> Double? {
        (raw[key] as? NSNumber)?.doubleValue
    }

    func int(_ key: String) -> Int? {
        (raw[key] as? NSNumber)?.intValue
    }

    func bool(_ key: String) -> Bool? {
        (raw[key] as? NSNumber)?.boolValue
    }

    func object(_ key: String) -> [String: Any]? {
        raw[key] as? [String: Any]
    }

    func strings(_ key: String) -> [String]? {
        raw[key] as? [String]
    }

    func stringMap(_ key: String) -> [String: String]? {
        raw[key] as? [String: String]
    }

    /// `{"x": 10, "y": 20}` under `key`.
    func point(_ key: String) -> CGPoint? {
        guard let o = object(key), let x = (o["x"] as? NSNumber)?.doubleValue, let y = (o["y"] as? NSNumber)?.doubleValue else {
            return nil
        }
        return CGPoint(x: x, y: y)
    }
}

func milliseconds(since start: Date) -> Int {
    Int((Date().timeIntervalSince(start) * 1000).rounded())
}
