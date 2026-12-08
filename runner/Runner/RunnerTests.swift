import XCTest

/// The DuoBridge runner: one UI test that doesn't end on its own. It serves UI automation commands
/// over HTTP, one at a time, for the apps the host allows, until the host sends `shutdown`.
///
/// Start it with `xcodebuild test-without-building … -only-testing:DuoBridgeRunner/RunnerTests/testServe
/// -test-timeouts-enabled NO -collect-test-diagnostics never` and these environment variables (each
/// prefixed with `TEST_RUNNER_` on the xcodebuild side, which strips the prefix):
/// `DUOBRIDGE_TOKEN` (required, 32+ characters), `DUOBRIDGE_PORT`, `DUOBRIDGE_LISTEN`
/// (comma-separated addresses to bind), `DUOBRIDGE_ALLOW` (comma-separated bundle ids),
/// `DUOBRIDGE_READ_THROUGH` (comma-separated bundle ids of processes that may be read besides the
/// allowed apps; only the share sheet's own is ever read; empty by default) and
/// `DUOBRIDGE_IDLE_SECONDS` (stop after this long without a command; default 1800).
final class RunnerTests: XCTestCase {
    override func setUp() {
        super.setUp()
        continueAfterFailure = true
    }

    /// XCTest failures (a tap on a missing element, typing with no keyboard focus, …) become error
    /// replies to the command that caused them instead of ending the session. They are not recorded
    /// against the test, so a long session doesn't end as a failed test.
    override func record(_ issue: XCTIssue) {
        IssueSink.shared.add(issue.compactDescription)
    }

    @MainActor
    func testServe() throws {
        let config: RunnerConfig
        do {
            config = try RunnerConfig.fromEnvironment()
        } catch {
            // No token, no service: nothing is listening, and the host sees why.
            log("DUOBRIDGE_RUNNER_REFUSED \(error)")
            return
        }
        let driver = Driver(config: config)
        let server = HTTPServer(config: config) { command, body in
            DispatchQueue.main.sync {
                MainActor.assumeIsolated { driver.handle(command: command, body: body) }
            }
        }
        do {
            try server.start()
        } catch {
            log("DUOBRIDGE_RUNNER_FAILED \(error)")
            server.stop()
            return
        }
        log("DUOBRIDGE_RUNNER_READY version=\(RunnerConfig.version) port=\(config.port) listen=\(config.listenHosts.joined(separator: ","))")
        // A request an earlier runner of this session left on the phone (it ended before the host
        // could clear it, and no restart came back): gone now. The host posts it again if it still waits.
        NoticeService.send { $0.removeDeliveredNotifications(withIdentifiers: ["duobridge-request"]) }

        while !driver.stopRequested {
            _ = RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.5))
            if server.secondsWithoutCommands > config.idleSeconds {
                log("DUOBRIDGE_RUNNER_IDLE no command for \(Int(config.idleSeconds)) s; stopping")
                break
            }
        }
        // Let the reply to `shutdown` reach the host before the test ends.
        let deadline = Date(timeIntervalSinceNow: 2)
        while !server.isIdle && Date() < deadline {
            _ = RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }
        server.stop()
        log("DUOBRIDGE_RUNNER_STOPPED")
    }
}
