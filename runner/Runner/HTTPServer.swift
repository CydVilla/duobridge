import Foundation
import Network

/// Lets exactly one of a request's outcomes (reply, timeout, hang-up) happen.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false

    func claim() -> Bool {
        lock.withLock {
            if claimed { return false }
            claimed = true
            return true
        }
    }
}

struct HTTPRequest: Sendable {
    let method: String
    let path: String
    let headers: [String: String]
    let body: Data
}

struct HTTPResponse: Sendable {
    var status: Int
    var body: Data

    static func json(_ object: [String: Any], status: Int = 200) -> HTTPResponse {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        else {
            let fallback = #"{"ok":false,"error":{"code":"internal","message":"reply was not valid JSON"}}"#
            return HTTPResponse(status: 500, body: Data(fallback.utf8))
        }
        return HTTPResponse(status: status, body: data)
    }

    static func error(_ status: Int, _ code: String, _ message: String) -> HTTPResponse {
        json(["ok": false, "error": ["code": code, "message": message]], status: status)
    }

    func serialized() -> Data {
        let reason = status < 400 ? "OK" : "Error"
        var out = Data("HTTP/1.1 \(status) \(reason)\r\n".utf8)
        out.append(Data("Content-Type: application/json\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".utf8))
        out.append(body)
        return out
    }
}

/// A small HTTP/1.1 server, one request per connection.
///
/// - Binds only the addresses the host named (loopback on a simulator, the CoreDevice tunnel
///   address on a phone), and drops connections from any other peer.
/// - Every request needs the session token; without it nothing else is looked at.
/// - Commands run one at a time on the main thread (XCUITest spins nested run loops, so they must
///   not overlap). `health` is answered on the network queue, so a busy runner still says so.
final class HTTPServer: @unchecked Sendable {
    static let maxHeaderBytes = 16 * 1024
    static let maxBodyBytes = 4 * 1024 * 1024
    static let requestTimeout: TimeInterval = 15

    private let config: RunnerConfig
    private let route: @Sendable (String, Data) -> HTTPResponse
    private let network = DispatchQueue(label: "dev.duobridge.runner.network")
    private let commands = DispatchQueue(label: "dev.duobridge.runner.commands")
    private let lock = NSLock()
    private var listeners: [NWListener] = []
    private var ready = 0
    private var failure: String?
    /// The command running now, with the connection its reply goes to; `replied` lets exactly one
    /// of the command itself and the stuck-query watchdog answer it. `call` and `limitMs` are the
    /// caller's own (X-DuoBridge-Call, X-DuoBridge-Limit-Ms), so a host whose call went unanswered
    /// can tell its own command from another caller's, and that one's limit.
    private var busy: (command: String, since: Date, connection: NWConnection, replied: Once, call: String?, limitMs: Int?)?
    private var sending = 0
    private var lastCommandAt = Date()
    private let started = Date()
    private let tunnelPrefixes: [Data]

    init(config: RunnerConfig, route: @escaping @Sendable (String, Data) -> HTTPResponse) {
        self.config = config
        self.route = route
        // A peer on a tunnel shares its /64 with the address we listen on (the Mac is ::2, the phone ::1).
        tunnelPrefixes = config.listenHosts.compactMap { IPv6Address($0) }.filter { !$0.isLoopback }.map { $0.rawValue.prefix(8) }
    }

    var isIdle: Bool {
        lock.withLock { busy == nil && sending == 0 }
    }

    /// Seconds since the last command finished (health checks don't count).
    var secondsWithoutCommands: TimeInterval {
        lock.withLock { busy == nil ? Date().timeIntervalSince(lastCommandAt) : 0 }
    }

    /// Starts every listener and waits (spinning the main run loop) until all are ready.
    func start() throws {
        for host in config.listenHosts {
            guard let port = NWEndpoint.Port(rawValue: config.port) else { throw RunnerError.badRequest("bad port") }
            let parameters = NWParameters.tcp
            parameters.allowLocalEndpointReuse = true
            parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(host), port: port)
            let listener = try NWListener(using: parameters)
            listener.stateUpdateHandler = { [weak self] state in
                guard let self else { return }
                self.lock.withLock {
                    switch state {
                    case .ready: self.ready += 1
                    case .failed(let error): self.failure = "\(host): \(error)"
                    default: break
                    }
                }
            }
            listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
            listener.start(queue: network)
            lock.withLock { listeners.append(listener) }
        }
        startWatchdog()
        let deadline = Date(timeIntervalSinceNow: 10)
        while Date() < deadline {
            let (count, failed) = lock.withLock { (ready, failure) }
            if let failed { throw RunnerError(500, "listen-failed", "Could not listen on \(failed)") }
            if count == config.listenHosts.count { return }
            _ = RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }
        throw RunnerError(500, "listen-failed", "Listeners were not ready after 10 s")
    }

    /// A command can't be interrupted on the main thread, so one that runs past this deadline ends
    /// the runner (the host sees it gone and starts a new one) rather than holding the device.
    private var watchdog: DispatchSourceTimer?
    /// Once a second: a SpringBoard query past `Watch.deadline` (see Watch.swift).
    private var queryWatch: DispatchSourceTimer?

    private func startWatchdog() {
        let deadline = config.commandDeadline
        let every = min(30, max(deadline / 4, 1))
        let timer = DispatchSource.makeTimerSource(queue: network)
        timer.schedule(deadline: .now() + every, repeating: every)
        timer.setEventHandler { [weak self] in
            guard let self, let current = self.lock.withLock({ self.busy }) else { return }
            if Date().timeIntervalSince(current.since) > deadline {
                log("DUOBRIDGE_RUNNER_HUNG \(current.command) ran past \(Int(deadline)) s; stopping the runner")
                exit(70)
            }
        }
        timer.resume()
        watchdog = timer

        let queries = DispatchSource.makeTimerSource(queue: network)
        queries.schedule(deadline: .now() + 1, repeating: 1)
        queries.setEventHandler { [weak self] in
            guard let stuck = Watch.shared.overdue() else { return }
            self?.answerStuck(stuck)
        }
        queries.resume()
        queryWatch = queries
    }

    /// A SpringBoard query that didn't return in time: the command it belongs to is answered now,
    /// saying so, and the runner ends (its main thread can't be got back), so the host restarts it
    /// at once instead of waiting out its own timeout.
    private func answerStuck(_ stuck: Watch.Stuck) {
        let stage = stuck.acted ? "after it had begun to act" : "before anything was done"
        log("DUOBRIDGE_RUNNER_STUCK \(stuck.command): \(stuck.what) didn't return within \(stuck.seconds) s (\(stage)); answering and stopping the runner")
        let body: [String: Any] = [
            "ok": false,
            "error": ["code": "runner-stuck",
                      "message": "The system (SpringBoard) didn't answer \(stuck.what) within \(stuck.seconds) s during \(stuck.command), \(stage); the runner is stopping so a new one can start."],
            "stuck": ["what": stuck.what, "command": stuck.command, "seconds": stuck.seconds, "acted": stuck.acted],
        ]
        guard let current = lock.withLock({ busy }), current.replied.claim() else { Self.endStuck() }
        current.connection.send(content: HTTPResponse.json(body, status: 503).serialized(), completion: .contentProcessed { [network] _ in
            // A moment for the bytes to leave before the process (and its socket) goes.
            network.asyncAfter(deadline: .now() + 0.3) { Self.endStuck() }
        })
        network.asyncAfter(deadline: .now() + 3) { Self.endStuck() }
    }

    /// At once, without exit handlers: the main thread is inside a query that won't return.
    private static func endStuck() -> Never {
        _exit(Watch.exitCode)
    }

    func stop() {
        watchdog?.cancel()
        queryWatch?.cancel()
        let all = lock.withLock { listeners }
        for listener in all { listener.cancel() }
    }

    // MARK: - Connections

    private func accept(_ connection: NWConnection) {
        guard peerAllowed(connection.endpoint) else {
            log("dropped a connection from \(connection.endpoint)")
            connection.cancel()
            return
        }
        connection.start(queue: network)
        let once = Once()
        network.asyncAfter(deadline: .now() + Self.requestTimeout) { [weak self] in
            guard once.claim() else { return }
            self?.reply(connection, .error(408, "request-timeout", "The request didn't arrive in time."))
        }
        receive(connection, buffer: Data(), once: once)
    }

    private func peerAllowed(_ endpoint: NWEndpoint) -> Bool {
        guard case let .hostPort(host, _) = endpoint else { return false }
        switch host {
        case .ipv4(let address):
            return address.isLoopback
        case .ipv6(let address):
            if address.isLoopback { return true }
            if let v4 = address.asIPv4, v4.isLoopback { return true }
            let prefix = address.rawValue.prefix(8)
            return tunnelPrefixes.contains(prefix)
        default:
            return false
        }
    }

    private func receive(_ connection: NWConnection, buffer: Data, once: Once) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            switch Self.parse(buffer) {
            case .incomplete:
                if isComplete || error != nil {
                    if once.claim() { connection.cancel() }
                } else {
                    self.receive(connection, buffer: buffer, once: once)
                }
            case .invalid(let status, let message):
                if once.claim() { self.reply(connection, .error(status, "bad-request", message)) }
            case .complete(let request):
                if once.claim() { self.dispatch(request, on: connection) }
            }
        }
    }

    private func dispatch(_ request: HTTPRequest, on connection: NWConnection) {
        guard authorized(request) else {
            reply(connection, .error(401, "unauthorized", "Missing or wrong session token."))
            return
        }
        guard request.path.hasPrefix("/v1/") else {
            reply(connection, .error(404, "not-found", "Unknown path."))
            return
        }
        let command = String(request.path.dropFirst(4))
        if command == "health" {
            reply(connection, health())
            return
        }
        guard request.method == "POST" else {
            reply(connection, .error(405, "bad-request", "Commands are POST requests."))
            return
        }
        let call = request.headers["x-duobridge-call"].map { String($0.prefix(64)) }
        let limitMs = request.headers["x-duobridge-limit-ms"].flatMap { Int($0) }
        commands.async { [self] in
            let replied = Once()
            lock.withLock { busy = (command, Date(), connection, replied, call, limitMs) }
            let response = route(command, request.body)
            lock.withLock {
                busy = nil
                lastCommandAt = Date()
            }
            if replied.claim() { reply(connection, response) }
        }
    }

    private func authorized(_ request: HTTPRequest) -> Bool {
        guard let header = request.headers["authorization"], header.hasPrefix("Bearer ") else { return false }
        return constantTimeEqual(Array(header.dropFirst(7).utf8), config.token)
    }

    private func health() -> HTTPResponse {
        let current = lock.withLock { busy }
        var body: [String: Any] = [
            "ok": true,
            "version": RunnerConfig.version,
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "uptimeMs": milliseconds(since: started),
            "allow": config.allow,
            "idleLimitSeconds": Int(config.idleSeconds),
            "busy": current != nil,
        ]
        if let current {
            body["command"] = current.command
            body["busyMs"] = milliseconds(since: current.since)
            if let call = current.call { body["call"] = call }
            if let limit = current.limitMs { body["limitMs"] = limit }
        }
        // A SpringBoard query in progress (see Watch.swift), and for how long.
        if let section = Watch.shared.section {
            body["query"] = section.what
            body["queryMs"] = section.ms
        }
        return .json(body)
    }

    private func reply(_ connection: NWConnection, _ response: HTTPResponse) {
        lock.withLock { sending += 1 }
        connection.send(content: response.serialized(), completion: .contentProcessed { [weak self] _ in
            connection.cancel()
            guard let self else { return }
            self.lock.withLock { self.sending -= 1 }
        })
    }

    // MARK: - Parsing

    enum Parsed {
        case incomplete
        case invalid(Int, String)
        case complete(HTTPRequest)
    }

    static func parse(_ data: Data) -> Parsed {
        let separator = Data([13, 10, 13, 10])
        guard let end = data.range(of: separator) else {
            return data.count > maxHeaderBytes ? .invalid(431, "Headers are too large.") : .incomplete
        }
        guard end.lowerBound - data.startIndex <= maxHeaderBytes,
              let head = String(data: data[data.startIndex..<end.lowerBound], encoding: .utf8)
        else {
            return .invalid(431, "Headers are too large or not UTF-8.")
        }
        var lines = head.components(separatedBy: "\r\n")
        let requestLine = lines.removeFirst().split(separator: " ")
        guard requestLine.count == 3 else { return .invalid(400, "Malformed request line.") }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            headers[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        if headers["transfer-encoding"] != nil { return .invalid(501, "Chunked bodies aren't supported.") }
        guard let length = Int(headers["content-length"] ?? "0"), length >= 0 else {
            return .invalid(400, "Bad Content-Length.")
        }
        guard length <= maxBodyBytes else { return .invalid(413, "The body is too large.") }
        let bodyStart = end.upperBound
        guard data.endIndex - bodyStart >= length else { return .incomplete }
        let target = String(requestLine[1])
        let path = target.split(separator: "?", maxSplits: 1).first.map(String.init) ?? target
        return .complete(HTTPRequest(
            method: String(requestLine[0]),
            path: path,
            headers: headers,
            body: data.subdata(in: bodyStart..<(bodyStart + length))
        ))
    }
}
