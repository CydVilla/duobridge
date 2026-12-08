// DuoBridgeXCTest.swift: fold, unfold, set the hinge of and rotate the iPhone Duo from a UI test,
// with no process beside xcodebuild. Part of DuoBridge; see README.md, "XCTest helper".
//
// Copy this one file into your UI test target (no bridging header, no package). With Xcode 27.1
// and later it compiles as Swift 5, and as Swift 6 with nonisolated default isolation, the usual
// shape of a UI test target, whose test classes are marked @MainActor. It also compiles in a
// module whose default isolation is MainActor, but an XCTestCase subclass doesn't (its inherited
// initialisers become main-actor), so a UI test target can't use that setting anyway.
//
//     try Duo.unfold(app)               // flat: the inner display, and the app's window follows
//     try Duo.rotate(.upright, app)     // the inner display held upright
//     try Duo.fold(app)                 // closed: the outer display
//
// Every call returns only after reading the result back: the hinge angle (or device orientation),
// and, when you pass the app, that its window moved to the right panel and turned; an app you
// pass must be in front. Otherwise it throws `Duo.Failure`. `State.checks` says what was read.
// Call it on the main thread (synchronous tests run there; mark an async test @MainActor).
//
// How it moves the hinge:
// - Where the runtime and Xcode offer Apple's `XCUIDevice.hinge` (XCUIHinge): that and
//   `XCUIDevice.orientation`.
// - Other simulators (iOS 27.1, 27.2, or an Xcode without XCUIHinge): the vendor HID event Device Hub's
//   hinge and orientation controls send, posted from the test runner, with CoreMotion's private
//   read-back. Compiled for simulator builds only.
// - A real iPhone Duo: nothing can move its hinge. Unless the run sets DUOBRIDGE_HUMAN=1, every
//   hinge or rotation call throws XCTSkip("blocked: needs a person to …") at once, so unattended
//   runs don't wait. With it, the helper asks a person: it prints one line,
//   `DUOBRIDGE-HUMAN-REQUEST {json}`, waits until the hinge reads the requested posture (held for
//   a second; within 10° of closed or of flat counts as closed or flat), prints
//   `DUOBRIDGE-HUMAN-DONE {json}` and carries on. If nobody does it in time it prints
//   `DUOBRIDGE-HUMAN-TIMEOUT {json}` and throws XCTSkip, never a failure or a pass. The request's
//   keys: "id", "action" (fold, unfold, hinge, rotate), "message" (what to do, in words),
//   "request" (the same in DuoBridge's words for a person), "timeoutSeconds", and "degrees" with
//   "posture" (folded, half-open, flat), or "orientation" with "folded" (whether the Duo is closed).
//   DONE and TIMEOUT repeat the "id" and "action"; DONE adds the "angle" and "orientation" read,
//   and "confirmed": "opened" for an unfold seen only as opened (no hinge reading on that OS: the
//   returned posture is then nil, never flat). Every line has "at", when it was printed (ms since
//   1970, the device's clock). If the wait's own loop stops coming round for 20 s (a call that
//   doesn't return), a watchdog prints TIMEOUT with a "reason" and removes the request's notice,
//   so nobody waits on a test that stopped answering; the call then skips as blocked.
//   While it waits it prints `DUOBRIDGE-HUMAN-READINGS {json}` each time a reading changes (the
//   device orientation, the window XCTest reports and its panel, the hinge, `Duo.appSize`). A
//   person's turn is done only while the posture it started from holds (closed, or open at 150°
//   or more, as on the host) and the app turned: its window, and with `Duo.appSize` its own size
//   too. A turn that reads right in a posture that doesn't prints `DUOBRIDGE-HUMAN-MISMATCH
//   {"words": …}` (and on a phone shows those words in place of the request) and isn't done. A
//   sign that the Duo turned (the device's own orientation a different upright value than at the
//   start, held 3 s, or the window reading turned) that the app's own evidence doesn't follow
//   within 10 s ends the request, blocked: TIMEOUT with the reason and every reading ("The Duo
//   was turned but the app didn't turn. Portrait Orientation Lock may be on, …").
//   On a real Duo the request also shows on the phone as a notification from the test runner
//   (permission asked once; shown again every 30 s; removed when done). Posted with the permission
//   granted but not seen on screen 15 s after its first post (a Focus hides banners), it prints
//   `DUOBRIDGE-HUMAN-INFO {"words": …}` once per run, words for the person only. `duobridge test run
//   --person` relays these lines as they are printed. It needs an Xcode with XCUIDevice.hinge (it,
//   and the two screens, say there is a hinge). It reads the hinge with XCUIHinge where the
//   runtime supports it; otherwise only the app's window, which tells the outer panel from the inner, so a half-open hinge
//   can't be confirmed there and skips at once. On a phone nothing sets the hinge or the
//   orientation: every posture and turn is the person's (setting XCUIDevice.orientation there
//   moved XCUITest's frames, not the app).
//
// Environment (pass it to the runner as TEST_RUNNER_<name> on the xcodebuild command line):
// - DUOBRIDGE_HUMAN=1: ask a person (on a real Duo; on a simulator, to try a host tool that
//   answers the requests).
// - DUOBRIDGE_HUMAN_TIMEOUT: seconds to wait for a person (default 120).
// - DUOBRIDGE_PHONE_LOGIC=1 (simulators only, a test hook): the phone's logic on a simulator.
//
// In-between angles: from iOS 27.2 the first move of a hinge gesture can stop short, and an
// event with the same value as the last is ignored, so the helper waits for the angle to settle
// and, when it is off, sends the target again nudged 0.001° inward, which lands. Where the
// runtime snaps angles below 5° to 0° and above 170° to 180°, asking for those throws. 0° and
// 180° must read back exactly, other angles within 0.05°. On older runtimes it opens to 170° on
// the way to flat (opening straight from the home screen can wedge SpringBoard there).

import XCTest
#if !targetEnvironment(simulator)
import UserNotifications
#endif

// Main-actor, like XCUIApplication. @preconcurrency lets Swift 5 tests that aren't marked
// @MainActor call it; Swift 5 then doesn't stop an async test calling it off the main thread, so
// every call checks the thread and fails with a clear message rather than racing.
@preconcurrency @MainActor
enum Duo {
    enum Posture: String, Sendable {
        case folded
        case halfOpen = "half-open"
        case flat

        /// Folded or flat within `tolerance` of the end stops: 0.01° for a hinge the helper set,
        /// 10° for one a person set.
        init(angle: Double, endsWithin tolerance: Double = Duo.endTolerance) {
            self = angle <= tolerance ? .folded : angle >= 180 - tolerance ? .flat : .halfOpen
        }
    }

    /// Device orientations the Duo's orientation control offers (there is no upside-down).
    enum Orientation: String, Sendable, CaseIterable {
        case portrait
        case landscapeLeft = "landscape-left"
        case landscapeRight = "landscape-right"

        /// The inner display held upright: a portrait UI with the fold running across it. On the
        /// Duo that is device landscape-left (the inner panel is mounted a quarter turn round).
        static var upright: Orientation { .landscapeLeft }

        var device: UIDeviceOrientation {
            switch self {
            case .portrait: .portrait
            case .landscapeLeft: .landscapeLeft
            case .landscapeRight: .landscapeRight
            }
        }

        init?(_ device: UIDeviceOrientation) {
            switch device {
            case .portrait: self = .portrait
            case .landscapeLeft: self = .landscapeLeft
            case .landscapeRight: self = .landscapeRight
            default: return nil
            }
        }
    }

    /// What a call read back.
    struct State: CustomStringConvertible, Sendable {
        var angle: Double?
        /// The posture the call accepted.
        var posture: Posture?
        /// Read back after the call; nil where nothing could be read.
        var orientation: Orientation?
        /// The app's window, when an app was passed.
        var window: CGRect?
        /// "XCUIHinge", "simulator HID" or "a person".
        var route: String
        /// Each check that passed, in order, and what couldn't be checked.
        var checks: [String]

        var description: String {
            "\(posture?.rawValue ?? "unknown") at \(angle.map { Duo.format($0) + "°" } ?? "?"), "
                + "\(orientation?.rawValue ?? "orientation unknown"), via \(route): \(checks.joined(separator: "; "))"
        }
    }

    struct Failure: Error, CustomStringConvertible, LocalizedError {
        let description: String
        var errorDescription: String? { description }
        init(_ description: String) { self.description = "DuoBridge: " + description }
    }

    /// Seconds to wait for each result (the hinge, the orientation, the app's window).
    static var timeout: TimeInterval = 30

    /// What the app itself shows of its window's size, as "WIDTHxHEIGHT" (nil when it can't be
    /// read), for an app that shows one (DuoBridge's demo app: its `window-size` label). When set,
    /// it is the final word on a turn a person makes: the turn is done only when the app's own size
    /// is turned too, and a window that reads turned while the app says it isn't fails with both
    /// readings. It is also logged beside the helper's readings while a person is asked.
    static var appSize: (@MainActor () -> String?)?

    /// Whether this device has a hinge. On a real device that takes an Xcode with
    /// `XCUIDevice.hinge` and two screens (the Duo's panels), since the hinge object alone isn't
    /// known to be reliable there.
    static var isAvailable: Bool {
        mainThreadOnly()
        #if targetEnvironment(simulator)
        return publicRoute || SimulatorHID.hingeAvailable
        #else
        return publicHinge != nil && XCUIScreen.screens.count > 1
        #endif
    }

    /// The hinge angle in degrees (0 closed, 180 flat), read now; nil without a readable hinge.
    static var hingeAngle: Double? {
        mainThreadOnly()
        return readAngle()
    }

    /// The posture the hinge reads now; nil without a readable hinge.
    static var posture: Posture? {
        mainThreadOnly()
        return readAngle().map { Posture(angle: $0) }
    }

    /// The device orientation read back now; nil where it can't be read. On a real device this
    /// is `XCUIDevice.orientation`, which may only report what was last set.
    static var orientation: Orientation? {
        mainThreadOnly()
        return readOrientation()
    }

    /// Closes the Duo (0°): the outer display.
    @discardableResult
    static func fold(_ app: XCUIApplication? = nil) throws -> State { try setHinge(0, app) }

    /// Opens the Duo flat (180°): the inner display.
    @discardableResult
    static func unfold(_ app: XCUIApplication? = nil) throws -> State { try setHinge(180, app) }

    /// Sets the hinge to `degrees` (0–180). With `app` (which must be in front), also waits for
    /// its window to settle on the panel the hinge puts it on (outer when folded, inner when flat,
    /// either when half-open).
    @discardableResult
    static func setHinge(_ degrees: Double, _ app: XCUIApplication? = nil) throws -> State {
        try requireMainThread()
        guard degrees.isFinite, degrees >= 0, degrees <= 180 else {
            throw Failure("the hinge angle must be 0–180°, not \(degrees)")
        }
        let verb = degrees == 0 ? "fold" : degrees == 180 ? "unfold" : "set the hinge to \(format(degrees))°"
        let byHand = Posture(angle: degrees, endsWithin: handTolerance)
        let message = switch byHand {
        case .folded: "fold the iPhone Duo closed"
        case .flat: "open the iPhone Duo flat"
        case .halfOpen: "open the iPhone Duo's hinge to about \(format(degrees))° (half-open)"
        }
        return try XCTContext.runActivity(named: "Duo: \(verb)") { _ in
            try requireInFront(app)
            let route = try requireRoute(toAsk: message)
            var checks: [String] = []
            let angle: Double?
            let posture: Posture?
            switch route {
            case .person where postureByHand(app) == byHand:
                // Already as asked (read back): nothing to ask a person.
                angle = readAngle()
                posture = byHand
                checks.append("already \(byHand.rawValue) (read back); nothing asked")
            case .person:
                if byHand == .halfOpen, readAngle() == nil {
                    throw XCTSkip("blocked: a half-open hinge can't be confirmed on a real Duo on this iOS "
                        + "(nothing reads the angle, and the app's window only tells the outer panel from the inner)")
                }
                let action = switch byHand {
                case .folded: "fold"
                case .flat: "unfold"
                case .halfOpen: "hinge"
                }
                angle = try askPerson(action: action, details: ["degrees": degrees, "posture": byHand.rawValue],
                                      message: message, words: Words.hinge(byHand, degrees: degrees),
                                      checks: &checks, readings: { readings(app) }) {
                    postureByHand(app) == byHand ? .done : .notYet
                }
                // Without a hinge reading, "flat" was only seen as "opened" (the inner panel shows
                // the app): the posture isn't claimed.
                posture = byHand == .flat && angle == nil ? nil : byHand
            case .publicAPI, .simulatorHID:
                if needsStaging, degrees > stagingAngle, let now = readAngle(), now < stagingAngle {
                    _ = try move(to: stagingAngle, via: route, checks: &checks)
                }
                let reached = try move(to: degrees, via: route, checks: &checks)
                angle = reached
                posture = Posture(angle: reached)
            }
            let orientation = readOrientation()
            // After a hinge move the window need only be steady on its panel. On a phone the UI
            // needn't follow how the device is held: at about 83° held landscape-right, the app sat
            // on the cover in portrait (a physical iPhone Duo). A simulator's UI follows.
            let turn = phoneLogic ? nil : orientation
            let window = try followWindow(app, panel: posture.flatMap(panel(for:)), orientation: turn,
                                          checks: &checks)
            return State(angle: angle, posture: posture, orientation: orientation, window: window,
                         route: route.name, checks: checks)
        }
    }

    /// Turns the Duo. `.upright` (landscape-left) holds the inner display upright. With `app`
    /// (which must be in front), also waits for its window to turn; an app that doesn't support
    /// the orientation fails here.
    @discardableResult
    static func rotate(_ target: Orientation, _ app: XCUIApplication? = nil) throws -> State {
        try requireMainThread()
        let message = "turn the iPhone Duo to \(target.rawValue)"
            + (target == .upright ? " (the inner display upright when open)" : "")
        return try XCTContext.runActivity(named: "Duo: rotate to \(target.rawValue)") { _ in
            try requireInFront(app)
            // Under the phone's logic a turn is confirmed by the app's window only: on a phone the
            // device orientation follows how it's held, not which way the app faces (measured
            // 2026-11-17), so without an app a turn can't be confirmed.
            if phoneLogic, app == nil {
                throw XCTSkip("not-run: on a phone a turn is confirmed by the app's window; pass the app in front")
            }
            // On a phone, already turned as asked (the app's window): nothing to ask, with or
            // without a person.
            let already = phoneLogic && isAvailable && orientationMatches(target, app)
            let route = already ? Route.person : try requireRoute(toAsk: message)
            var checks: [String] = []
            var keep: Posture?
            if already { checks.append("already \(target.rawValue) (read back); nothing asked") }
            switch route {
            case .publicAPI:
                try setOrientation(target)
                try waitForOrientation(target, app: app, checks: &checks)
            case .simulatorHID:
                #if targetEnvironment(simulator)
                try SimulatorHID.rotate(to: target, timeout: timeout)
                checks.append("CoreMotion's device orientation read back \(target.rawValue)")
                #endif
            case .person where already:
                break
            case .person:
                // On a simulator, Apple's orientation route first, then a person if it didn't take.
                // On a phone never: setting XCUIDevice.orientation there turns only XCUITest's
                // coordinates (the app's window frame then reads turned) while the app stays as
                // it was (seen on a physical iPhone Duo), and DuoBridge never sets
                // a phone's orientation. A person turns it.
                var turnedAlready = false
                if !phoneLogic {
                    try setOrientation(target)
                    turnedAlready = (try? waitForOrientation(target, app: app, checks: &checks, within: 10)) != nil
                }
                if !turnedAlready {
                    let folded = postureByHand(app) == .folded
                    // The posture the request asks to keep: closed when it starts closed, else flat.
                    keep = folded ? .folded : .flat
                    let watch = TurnWatch(target: target, keep: folded ? .folded : .flat, startFace: readDeviceFace())
                    _ = try askPerson(action: "rotate", details: ["orientation": target.rawValue, "folded": folded],
                                      message: message, words: Words.rotate(target, folded: folded),
                                      checks: &checks, readings: { readings(app) }) {
                        watch.progress(app)
                    }
                }
            }
            let angle = readAngle()
            // A person's turn keeps the posture it started from (checked in the done condition).
            let posture = route == .person ? (keep ?? postureByHand(app)) : angle.map { Posture(angle: $0) }
            let window = try followWindow(app, panel: posture.flatMap(panel(for:)), orientation: target,
                                          checks: &checks)
            // Report what reads back: an independent reading, else the app's window that turned.
            var orientation = readOrientation()
            if orientation == nil, window != nil { orientation = target }
            return State(angle: angle, posture: posture, orientation: orientation, window: window,
                         route: route.name, checks: checks)
        }
    }

    /// A screenshot of the panel that shows the UI. With the public hinge route that is
    /// `XCUIScreen.main`, taken to follow the active panel. With Xcode 27.1 `XCUIScreen.main` is always the outer
    /// display and the inner one is the other screen; which panel shows the UI comes from the
    /// app's window when the app is in front, otherwise from the hinge angle. The dark panel is
    /// never captured: on some runtimes that fails the test.
    static func screenshot(_ app: XCUIApplication? = nil) throws -> XCUIScreenshot {
        try requireMainThread()
        try requireInFront(app)
        let screens = XCUIScreen.screens
        guard isAvailable, publicHinge == nil, screens.count > 1,
              let inner = screens.first(where: { $0 != XCUIScreen.main }) else {
            return XCUIScreen.main.screenshot()
        }
        var panel = app.flatMap(windowFrame).flatMap(Panel.init(window:))
        if panel == nil, let angle = readAngle() {
            panel = angle <= 30 ? .outer : angle >= 120 ? .inner : nil
        }
        guard let panel else {
            throw Failure("can't tell which panel shows the UI half-open; pass the app in front")
        }
        return panel == .inner ? inner.screenshot() : XCUIScreen.main.screenshot()
    }

    // MARK: - Routes

    private enum Route {
        case publicAPI, simulatorHID, person

        var name: String {
            switch self {
            case .publicAPI: "XCUIHinge"
            case .simulatorHID: "simulator HID"
            case .person: "a person"
            }
        }
    }

    /// The runtime (the simulator's or the device's iOS) is new enough for Apple's public hinge
    /// and orientation API. The version below is the cut-off DuoBridge checks; keep it as is.
    private static var runtimeHasPublicHinge: Bool {
        ProcessInfo.processInfo.isOperatingSystemAtLeast(OperatingSystemVersion(majorVersion: 27, minorVersion: 3,
                                                                                patchVersion: 0))
    }

    /// XCUIHinge and XCUIDevice.orientation work: a new enough runtime and an Xcode that has them.
    /// On an older runtime the hinge object can exist but reading it fails the test; with Xcode
    /// 27.1 there is no hinge object, and the simulator HID route is used.
    private static var publicRoute: Bool { runtimeHasPublicHinge && publicHinge != nil }

    /// On older runtimes an open straight to flat can wedge SpringBoard (see the header).
    private static var needsStaging: Bool { !runtimeHasPublicHinge }

    /// `XCUIDevice.shared.hinge` (newer Xcode releases), reached by name so this compiles with Xcode 27.1.
    private static var publicHinge: NSObject? {
        let device = XCUIDevice.shared as NSObject
        guard device.responds(to: NSSelectorFromString("hinge")) else { return nil }
        return device.value(forKey: "hinge") as? NSObject
    }

    private static var askPersonRequested: Bool { environment("DUOBRIDGE_HUMAN") == "1" }

    /// The phone's logic: nothing sets the hinge or the orientation; every posture and turn is a
    /// person's, confirmed only by readings. Always on a phone. On a simulator only as a test hook,
    /// never by default: `DUOBRIDGE_PHONE_LOGIC=1` (through xcodebuild, `TEST_RUNNER_DUOBRIDGE_PHONE_LOGIC=1`),
    /// with something moving the simulator with DuoBridge's CLI (scripts/answer-requests.mjs), so
    /// the phone's path runs before it meets a person.
    static var phoneLogic: Bool {
        #if targetEnvironment(simulator)
        return environment("DUOBRIDGE_PHONE_LOGIC") == "1"
        #else
        return true
        #endif
    }

    /// The only place the helper turns the device itself; never under the phone's logic.
    private static func setOrientation(_ target: Orientation) throws {
        guard !phoneLogic else { throw Failure("the phone's logic never sets the orientation; a person turns it") }
        XCUIDevice.shared.orientation = target.device
    }

    private static func requireRoute(toAsk message: String) throws -> Route {
        guard isAvailable else { throw Failure("this device has no hinge (Duo.isAvailable is false)") }
        if phoneLogic {
            guard askPersonRequested else {
                throw XCTSkip("blocked: needs a person to \(message) on a real iPhone Duo "
                    + "(run with TEST_RUNNER_DUOBRIDGE_HUMAN=1 to ask one and wait)")
            }
            return .person
        }
        if askPersonRequested { return .person }
        return publicRoute ? .publicAPI : .simulatorHID
    }

    private static func requireMainThread() throws {
        guard Thread.isMainThread else { throw Failure(offMainMessage) }
    }

    private static func mainThreadOnly() {
        precondition(Thread.isMainThread, "DuoBridge: " + offMainMessage)
    }

    private nonisolated static let offMainMessage =
        "call Duo on the main thread. Synchronous tests run there; mark an async test, or its class, @MainActor."

    private static func requireInFront(_ app: XCUIApplication?) throws {
        guard let app else { return }
        let state = app.state
        guard state == .runningForeground else {
            let name = switch state {
            case .notRunning: "not running"
            case .runningBackgroundSuspended: "suspended in the background"
            case .runningBackground: "in the background"
            default: "in an unknown state"
            }
            throw Failure("the app passed is \(name), not in front: launch or activate it first, or call without it")
        }
    }

    // MARK: - Reading back

    private static func readAngle() -> Double? {
        if publicRoute, let hinge = publicHinge, hinge.responds(to: NSSelectorFromString("angle")),
           let radians = (hinge.value(forKey: "angle") as? NSNumber)?.doubleValue {
            return radians * 180 / .pi
        }
        #if targetEnvironment(simulator)
        return SimulatorHID.readAngle()
        #else
        return nil
        #endif
    }

    /// The device orientation: CoreMotion's on simulators before the public route, otherwise
    /// `XCUIDevice.orientation`, which on simulators with the public route follows the device
    /// state but on a real device may only report what was last set.
    private static func readOrientation() -> Orientation? {
        #if targetEnvironment(simulator)
        if publicRoute { return Orientation(XCUIDevice.shared.orientation) }
        return SimulatorHID.readOrientation()
        #else
        return runtimeHasPublicHinge ? Orientation(XCUIDevice.shared.orientation) : nil
        #endif
    }

    /// Whether `readOrientation()` is known to be independent of what the helper last set.
    private static var orientationReadIsIndependent: Bool {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    /// The posture a person has set: within 10° of closed counts as folded and within 10° of flat
    /// as flat. Where the hinge can't be read (a real Duo on an older iOS), the app's window
    /// decides: the outer panel is folded, the inner flat.
    private static func postureByHand(_ app: XCUIApplication?) -> Posture? {
        if let angle = readAngle() { return Posture(angle: angle, endsWithin: handTolerance) }
        guard let panel = app.flatMap(windowFrame).flatMap(Panel.init(window:)) else { return nil }
        return panel == .outer ? .folded : .flat
    }

    /// Whether the device is turned to `target`: from the app's window when one is in front (it
    /// turns with the device), otherwise from `readOrientation()`.
    private static func orientationMatches(_ target: Orientation, _ app: XCUIApplication?) -> Bool {
        DuoDecisions.turned(to: target.rawValue, window: app.flatMap(windowFrame), appPassed: app != nil,
                            deviceOrientation: readOrientation()?.rawValue, phoneLogic: phoneLogic)
    }

    /// Waits until a reading is steady: two readings 0.2 s apart within 0.01°. A reading still at
    /// `start` only counts after a second, so an event that hasn't landed yet isn't taken for one
    /// that was dropped.
    private static func settledAngle(from start: Double, within seconds: TimeInterval) -> Double? {
        let begin = Date()
        pump(0.3)
        var previous: Double?
        while Date().timeIntervalSince(begin) < seconds {
            if let angle = readAngle() {
                let unmoved = abs(angle - start) < 0.01 && Date().timeIntervalSince(begin) < 1
                if let previous, abs(angle - previous) < 0.01, !unmoved { return angle }
                previous = angle
            }
            pump(0.2)
        }
        return previous
    }

    private static func move(to target: Double, via route: Route, checks: inout [String]) throws -> Double {
        guard !phoneLogic else { throw Failure("the phone's logic never sets the hinge; a person moves it") }
        let isEnd = target == 0 || target == 180
        let tolerance = isEnd ? endTolerance : midTolerance
        guard var reading = readAngle() else { throw Failure("couldn't read the hinge angle") }
        if abs(reading - target) <= tolerance {
            checks.append("hinge already at \(format(reading))°")
            return reading
        }
        let deadline = Date().addingTimeInterval(timeout)
        var value = target
        for attempt in 1...maxEvents {
            send(value, via: route)
            let remaining = deadline.timeIntervalSinceNow
            guard remaining > 0, let settled = settledAngle(from: reading, within: min(remaining, 10)) else { break }
            reading = settled
            if abs(reading - target) <= tolerance {
                checks.append("hinge read back \(format(reading))° (\(attempt) \(attempt == 1 ? "event" : "events"))")
                return reading
            }
            // Off target: a dropped event, or the first move of a gesture stopping short. The same
            // value again is ignored, so an in-between target is sent a hair inside itself.
            if !isEnd { value = target + (target <= 90 ? 1 : -1) * nudge * Double(attempt) }
        }
        let snapped = !isEnd && (abs(reading) <= endTolerance || abs(reading - 180) <= endTolerance)
        throw Failure("the hinge reads \(format(reading))° after asking for \(format(target))°"
            + (snapped ? " (this iOS snaps angles below 5° to 0° and above 170° to 180°)" : ""))
    }

    private static func send(_ degrees: Double, via route: Route) {
        switch route {
        case .publicAPI:
            publicHinge?.setValue(NSNumber(value: degrees * .pi / 180), forKey: "angle")
        case .simulatorHID:
            #if targetEnvironment(simulator)
            SimulatorHID.sendAngle(degrees)
            #endif
        case .person:
            break
        }
    }

    /// Waits for the orientation to read `target`, preferring the app's window when one is in
    /// front. Where only `XCUIDevice.orientation` on a real device can be read, says so.
    private static func waitForOrientation(_ target: Orientation, app: XCUIApplication?, checks: inout [String],
                                           within seconds: TimeInterval? = nil) throws {
        let deadline = Date().addingTimeInterval(seconds ?? timeout)
        repeat {
            if orientationMatches(target, app) {
                if app != nil {
                    checks.append("the app's window turned for \(target.rawValue)")
                } else if orientationReadIsIndependent {
                    checks.append("XCUIDevice.orientation read back \(target.rawValue) (it follows the device state on this runtime)")
                } else {
                    checks.append("XCUIDevice.orientation reads \(target.rawValue), which on a real device may only "
                        + "repeat what was set: pass the app to check its window")
                }
                return
            }
            pump(0.25)
        } while Date() < deadline
        if let app, let frame = windowFrame(app) {
            throw Failure("the app's window (\(Int(frame.width))×\(Int(frame.height))) didn't turn for \(target.rawValue): "
                + "does the app support that orientation?")
        }
        throw Failure("the device orientation reads \(readOrientation()?.rawValue ?? "unknown") after asking for "
            + target.rawValue)
    }

    // MARK: - The app's window

    private typealias Panel = DuoDecisions.Panel

    /// The panel a posture puts the UI on; half-open is up to SpringBoard.
    private static func panel(for posture: Posture) -> Panel? {
        switch posture {
        case .folded: .outer
        case .flat: .inner
        case .halfOpen: nil
        }
    }

    /// The app's main window, from a snapshot: nil while it has none (a panel swap can briefly
    /// remove it), instead of the test failure reading `.frame` of a missing element records.
    private static func windowFrame(_ app: XCUIApplication) -> CGRect? {
        guard app.state == .runningForeground else { return nil }
        return (try? app.windows.firstMatch.snapshot())?.frame
    }

    /// With an app, waits until its window is steady (the same frame twice, 0.25 s apart) on
    /// `panel` (any panel when nil), turned the way `orientation` turns that panel. The app must
    /// still be in front.
    private static func followWindow(_ app: XCUIApplication?, panel want: Panel?, orientation: Orientation?,
                                     checks: inout [String]) throws -> CGRect? {
        guard let app else {
            checks.append("window not checked: no app passed")
            return nil
        }
        try requireInFront(app)
        let deadline = Date().addingTimeInterval(timeout)
        var previous: CGRect?
        var frame: CGRect?
        while Date() < deadline {
            frame = windowFrame(app)
            if let frame, DuoDecisions.windowAccepted(frame, panel: want, turnedFor: orientation?.rawValue) {
                if frame == previous {
                    checks.append("window \(Int(frame.width))×\(Int(frame.height)) on the \(Panel(window: frame).map { "\($0)" } ?? "?") panel")
                    return frame
                }
                previous = frame
            } else {
                previous = nil
            }
            pump(0.25)
        }
        try requireInFront(app)
        let expected = [want.map { "on the \($0) panel" }, orientation.map { "turned for \($0.rawValue)" }]
            .compactMap { $0 }.joined(separator: ", ")
        let seen = frame.map { "\(Int($0.width))×\(Int($0.height))" } ?? "missing"
        throw Failure("the app's window is \(seen), not \(expected.isEmpty ? "steady" : expected)"
            + (orientation == nil ? "" : " (does the app support that orientation?)"))
    }

    // MARK: - A person (real hardware, or DUOBRIDGE_HUMAN=1)

    /// Every reading the helper has, as words, for DUOBRIDGE-HUMAN-READINGS: the device orientation,
    /// the window XCTest reports and the panel it is on, the hinge, and the app's own size.
    private static func readings(_ app: XCUIApplication?) -> [String: String] {
        let window = app.flatMap(windowFrame)
        return [
            "deviceOrientation": readOrientation()?.rawValue ?? "unknown",
            "window": window.map { "\(Int($0.width))x\(Int($0.height))" } ?? "none",
            "panel": window.flatMap(Panel.init(window:)).map { "\($0)" } ?? "none",
            "angle": readAngle().map { format(($0 * 10).rounded() / 10) } ?? "unknown",
            "appSize": appSize.flatMap { $0() } ?? "unknown",
        ]
    }

    /// The device's own orientation as one of its four upright values ("portrait",
    /// "portrait-upside-down", "landscape-left", "landscape-right"); nil when face up or down, or
    /// unknown. On a phone this is `XCUIDevice.orientation`, whose frame for the open Duo isn't
    /// known: only a change in it is used, never which way it says the phone faces.
    private static func readDeviceFace() -> String? {
        #if targetEnvironment(simulator)
        if !publicRoute { return SimulatorHID.readOrientation()?.rawValue }
        #endif
        return switch XCUIDevice.shared.orientation {
        case .portrait: "portrait"
        case .portraitUpsideDown: "portrait-upside-down"
        case .landscapeLeft: "landscape-left"
        case .landscapeRight: "landscape-right"
        default: nil
        }
    }

    /// A person's turn, read each turn of the wait. Done only while the posture it started from
    /// still holds (closed, or open at 150° or more) and the app turned: its window, and its own
    /// size where it gives one (`Duo.appSize`). A turn that reads right in a posture that doesn't
    /// is said in words, never done. A sign that the Duo turned (the device's own orientation now
    /// a different upright value than at the start, held 3 s; or the window reading turned) with
    /// the app's own evidence not following within 10 s ends the request, blocked, with every
    /// reading: Portrait Orientation Lock, or an app that doesn't support the orientation.
    private final class TurnWatch {
        let target: Orientation
        let keep: Posture
        let startFace: String?
        private var faceChanged: (value: String, since: Date)?
        private var signSince: Date?

        init(target: Orientation, keep: Posture, startFace: String?) {
            self.target = target
            self.keep = keep
            self.startFace = startFace
        }

        @MainActor
        func progress(_ app: XCUIApplication?) -> Progress {
            let now = Date()
            guard let posture = postureByHand(app) else { return .notYet }
            let angle = readAngle()
            let window = app.flatMap(windowFrame)
            let byWindow = orientationMatches(target, app)
            let face = readDeviceFace()
            if let face, DuoDecisions.deviceTurned(from: startFace, to: face) {
                if faceChanged?.value != face { faceChanged = (face, now) }
            } else {
                faceChanged = nil
            }
            let lost = DuoDecisions.turnPostureLost(keep: keep.rawValue, angle: angle, posture: posture.rawValue)
            if byWindow, let lost {
                signSince = nil
                return .mismatch(kind: lost.kind, words: lost.words)
            }
            // The app's own evidence: its window turned, and its own size where it gives one.
            let says = appSize.flatMap { $0() }
            let appAgrees = appSize == nil ? true : DuoDecisions.appTurned(size: says, to: target.rawValue, window: window)
            if byWindow, appAgrees == true {
                signSince = nil
                return .done
            }
            // A sign the Duo turned that the app hasn't followed: the window alone, or the device's
            // own orientation held 3 s with the posture kept.
            let deviceSign = lost == nil && faceChanged.map { now.timeIntervalSince($0.since) >= 3 } == true
            guard byWindow || deviceSign else {
                signSince = nil
                return .notYet
            }
            signSince = signSince ?? now
            guard now.timeIntervalSince(signSince!) >= 10 else { return .notYet }
            let readings = [
                "the device's own orientation \(face ?? "unknown") (\(startFace ?? "unknown") at the start)",
                "the app's window \(window.map { "\(Int($0.width))×\(Int($0.height))" } ?? "unread")\(window.flatMap(Panel.init(window:)).map { " on the \($0) panel" } ?? "") (\(byWindow ? "reads turned" : "not turned"))",
                "the app's own size \(says ?? (appSize == nil ? "not given" : "unread"))",
                "hinge \(angle.map { "\(format(($0 * 10).rounded() / 10))°" } ?? "unread")",
            ]
            return .cannot("The Duo was turned but the app didn't turn. Portrait Orientation Lock may be on, or the app doesn't support this orientation. Readings: \(readings.joined(separator: ", "))")
        }
    }

    /// The request in the words DuoBridge's `await-human` uses: one action, plain words, and what
    /// must stay true while doing it.
    enum Words {
        static func hinge(_ posture: Posture, degrees: Double) -> String {
            switch posture {
            case .folded: "Please fold the Duo fully closed"
            case .flat: "Please open the Duo fully flat, like a tablet, and leave it there"
            case .halfOpen: "Please open the Duo part way (about 90°) and hold it there. Aim for about \(Int(degrees.rounded()))°"
            }
        }

        /// A turn's words, kept in DuoDecisions (turnWords) so the decisions test reads the ones shipped.
        static func rotate(_ target: Orientation, folded: Bool) -> String {
            DuoDecisions.turnWords(to: target.rawValue, folded: folded)
        }
    }

    private static var firstWaitSaid = false

    /// Prints DUOBRIDGE-HUMAN-REQUEST, waits until `done` holds for a second, prints
    /// DUOBRIDGE-HUMAN-DONE; or prints DUOBRIDGE-HUMAN-TIMEOUT and throws XCTSkip. On a real Duo
    /// the request also shows on the phone (see PhoneBanner), shown again every 30 s while waiting.
    /// Where a person's request stands, read each turn of the wait (DuoDecisions.Progress).
    typealias Progress = DuoDecisions.Progress

    private static func askPerson(action: String, details: [String: Any], message: String, words: String,
                                  checks: inout [String], readings: (() -> [String: String])? = nil,
                                  progress: () -> Progress) throws -> Double? {
        let wait = environment("DUOBRIDGE_HUMAN_TIMEOUT").flatMap(TimeInterval.init) ?? 120
        let id = String(UUID().uuidString.prefix(8)).lowercased()
        var request = details
        var words = words
        // DUOBRIDGE_HUMAN_FIRST_WAIT=30: the first request asks to be done only once it has shown
        // a second time, so its reminder can be seen; said in the request's own words, everywhere.
        if !firstWaitSaid, let firstWait = environment("DUOBRIDGE_HUMAN_FIRST_WAIT").flatMap(Int.init), firstWait > 0 {
            firstWaitSaid = true
            request["firstWait"] = firstWait
            words += ", but first wait until this request shows a second time (about \(firstWait) s)"
        }
        request["id"] = id
        request["action"] = action
        request["message"] = message
        request["request"] = words
        request["timeoutSeconds"] = wait
        #if !targetEnvironment(simulator)
        try askToAllowNotices(wait: wait)
        #endif
        emit("DUOBRIDGE-HUMAN-REQUEST", request)
        // If this loop stops coming round (a call that doesn't return), the request ends anyway.
        let watch = RequestWatch(id: id, action: action)
        defer { watch.cancel() }
        let stalled = { (reason: String) in XCTSkip("blocked: needs a person to \(message): \(reason)") }
        #if !targetEnvironment(simulator)
        var shown = 0
        var firstPost: Date?
        var seenOnce = false
        // Each time the request goes on the phone: whether our banner was then seen on screen, read
        // by our own title and the request's text only.
        let notice = { (text: String) in
            shown += 1
            firstPost = firstPost ?? Date()
            watch.alive("posting the request on the phone and looking for its banner")
            let seen = PhoneBanner.show(text)
            seenOnce = seenOnce || seen
            emit("DUOBRIDGE-HUMAN-NOTICE", ["id": id, "shown": shown, "seen": seen])
        }
        defer { PhoneBanner.clear() }
        #endif
        // The banner has one current text: the request's words, or the words for the kind of
        // mismatch now read. It goes up when the kind changes, as the 30 s reminder, never twice in
        // 10 s (DuoDecisions.bannerAction); a new kind of mismatch also prints one MISMATCH line.
        var banner = DuoDecisions.BannerState()
        let begun = Date()
        let show = { (kind: String, text: String) in
            let step = DuoDecisions.bannerAction(&banner, now: Date().timeIntervalSince(begun), kind: kind)
            if step == .postAndSay { emit("DUOBRIDGE-HUMAN-MISMATCH", ["id": id, "action": action, "words": text]) }
            #if !targetEnvironment(simulator)
            if step != .none { notice(text + ".") }
            #endif
        }
        show("request", words)
        let deadline = Date().addingTimeInterval(wait)
        var heldSince: Date?
        var lastReadings: [String: String]?
        while Date() < deadline {
            if let reason = watch.stalled { throw stalled(reason) }
            watch.alive("reading the hinge and the app's window")
            // Every reading side by side, each time one changes: what follows what, whatever the outcome.
            if let now = readings?(), now != lastReadings {
                lastReadings = now
                emit("DUOBRIDGE-HUMAN-READINGS", (now as [String: Any]).merging(["id": id]) { _, new in new })
            }
            let state = progress()
            // The person holding the phone reads a mismatch there too, in place of the request; a
            // pass that ends the request (done, or can't be done) posts nothing.
            if let shown = DuoDecisions.bannerText(state, request: words) { show(shown.kind, shown.text) }
            #if !targetEnvironment(simulator)
            // Posted but never seen on screen (a Focus hides banners): said once per run, as INFO.
            if DuoDecisions.focusHint(permission: noticePermission, sinceFirstPost: firstPost.map { Date().timeIntervalSince($0) },
                                      seen: seenOnce, waiting: DuoDecisions.bannerText(state, request: words) != nil, said: focusHintSaid) {
                focusHintSaid = true
                emit("DUOBRIDGE-HUMAN-INFO", ["id": id, "words": DuoDecisions.focusHintWords])
            }
            #endif
            if case .cannot(let reason) = state {
                if let stall = watch.claim() { throw stalled(stall) }
                emit("DUOBRIDGE-HUMAN-TIMEOUT", ["id": id, "action": action, "reason": reason])
                throw XCTSkip("blocked: needs a person to \(message): \(reason)")
            }
            if case .done = state {
                heldSince = heldSince ?? Date()
                if Date().timeIntervalSince(heldSince!) >= 1 {
                    if let reason = watch.claim() { throw stalled(reason) }
                    let angle = readAngle()
                    var reply: [String: Any] = ["id": id, "action": action]
                    if let angle { reply["angle"] = (angle * 10).rounded() / 10 }
                    if let orientation = readOrientation() { reply["orientation"] = orientation.rawValue }
                    // An unfold with no hinge reading is only seen as opened, never as flat.
                    let openedOnly = action == "unfold" && angle == nil
                    if openedOnly { reply["confirmed"] = "opened" }
                    emit("DUOBRIDGE-HUMAN-DONE", reply)
                    checks.append(openedOnly
                        ? "a person opened it (the inner panel shows the app); flat not confirmed: no hinge reading on this OS"
                        : "a person did it: \(message)")
                    return angle
                }
            } else {
                heldSince = nil
            }
            watch.alive("waiting")
            pump(0.5)
        }
        if let reason = watch.claim() { throw stalled(reason) }
        emit("DUOBRIDGE-HUMAN-TIMEOUT", ["id": id, "action": action])
        throw XCTSkip("blocked: needs a person to \(message) (waited \(Int(wait)) s)")
    }

    #if !targetEnvironment(simulator)
    private static var noticesAsked = false
    /// The UI test runner's notification permission as read (or asked) once per run; nil before.
    private static var noticePermission: String?
    /// Whether the Focus hint (DuoDecisions.focusHint) was said in this run.
    private static var focusHintSaid = false

    /// Once per run, before the first request on a phone: iOS asks whether the UI test runner may
    /// show notifications. Tapping Allow is the person's one action, asked like any other request
    /// and confirmed by the permission itself (DONE), or TIMEOUT when it was declined or nobody
    /// answered; the requests still go out on the host either way.
    private static func askToAllowNotices(wait: TimeInterval) throws {
        guard !noticesAsked else { return }
        noticesAsked = true
        // Already settled, or unreadable ("unknown": the system didn't answer the read): said once,
        // so the host can tell "allowed before", "refused" and "couldn't be read" apart.
        let before = PhoneBanner.authorization()
        noticePermission = before
        guard before == "not-determined" else {
            emit("DUOBRIDGE-HUMAN-NOTICE", ["permission": before])
            return
        }
        let id = String(UUID().uuidString.prefix(8)).lowercased()
        emit("DUOBRIDGE-HUMAN-REQUEST", ["id": id, "action": "allow-notifications", "message": "allow notifications", "timeoutSeconds": wait,
                                         "request": "Please tap Allow when the phone asks whether DuoBridge may send notifications"])
        let watch = RequestWatch(id: id, action: "allow-notifications")
        defer { watch.cancel() }
        watch.alive("asking for the notification permission")
        PhoneBanner.askPermission()
        let deadline = Date().addingTimeInterval(wait)
        var status = "not-determined"
        while Date() < deadline {
            watch.alive("reading the notification permission")
            status = PhoneBanner.authorization()
            if status != "not-determined" { break }
            watch.alive("waiting")
            pump(0.5)
        }
        noticePermission = status
        if let reason = watch.claim() { throw XCTSkip("blocked: needs a person to allow notifications: \(reason)") }
        let reply: [String: Any] = ["id": id, "action": "allow-notifications", "authorization": status]
        emit(status == "authorized" || status == "provisional" ? "DUOBRIDGE-HUMAN-DONE" : "DUOBRIDGE-HUMAN-TIMEOUT", reply)
    }
    #endif

    /// One machine-readable line on the runner's standard output, written straight to the file
    /// descriptor so a host tool watching xcodebuild sees it at once. Each carries "at", when it
    /// was printed (ms since 1970, the device's clock), so the host can say how late it arrived.
    nonisolated fileprivate static func emit(_ marker: String, _ fields: [String: Any]) {
        var object = fields
        object["at"] = Int64((Date().timeIntervalSince1970 * 1000).rounded())
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
        let line = marker + " " + (String(data: data, encoding: .utf8) ?? "{}") + "\n"
        FileHandle.standardOutput.write(Data(line.utf8))
    }

    // MARK: - Small things

    private static let stagingAngle = 170.0
    nonisolated static let endTolerance = 0.01
    private nonisolated static let handTolerance = 10.0
    private static let midTolerance = 0.05
    private static let nudge = 0.001
    private static let maxEvents = 4

    /// Read each time (getenv, not ProcessInfo's copy), so a test can change it with setenv.
    private static func environment(_ name: String) -> String? { getenv(name).map { String(cString: $0) } }

    /// Lets the main run loop (and so CoreMotion's callbacks on the main queue) run.
    static func pump(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    nonisolated static func format(_ degrees: Double) -> String {
        String(format: degrees == degrees.rounded() ? "%.0f" : "%.3f", degrees)
    }
}

#if !targetEnvironment(simulator)
/// A real Duo: the person is holding the phone, so the request also shows on it, as a local
/// notification from the UI test runner (public UserNotifications only). Permission is asked once
/// per run, as its own request (tap Allow); if it's declined, nothing shows and the request still
/// goes out on the host. Shown again every 30 s while waiting; removed when done.
@MainActor
private enum PhoneBanner {
    nonisolated static let identifier = "duobridge-xctest-request"

    static func askPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    /// The UI test runner's notification permission, as UserNotifications reports it.
    static func authorization() -> String {
        let box = StatusBox()
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let name = switch settings.authorizationStatus {
            case .notDetermined: "not-determined"
            case .denied: "denied"
            case .authorized: "authorized"
            case .provisional: "provisional"
            case .ephemeral: "ephemeral"
            @unknown default: "unknown"
            }
            box.set(name)
        }
        let deadline = Date().addingTimeInterval(5)
        while box.value == nil, Date() < deadline { Duo.pump(0.05) }
        return box.value ?? "unknown"
    }

    /// Posts the request and says whether our banner then shows on screen (up to 4 s). SpringBoard
    /// is asked only whether an element exists whose label holds our title and this text, outside
    /// Notification Center's hidden list; this code reads only the counts.
    static func show(_ text: String) -> Bool {
        let content = UNMutableNotificationContent()
        content.title = "DuoBridge"
        content.body = text
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil)) { _ in }
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let ours = NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", String(text.prefix(40)), "DuoBridge")
        let deadline = Date().addingTimeInterval(4)
        repeat {
            let all = springboard.descendants(matching: .any).matching(ours).count
            let hidden = springboard.descendants(matching: .any).matching(identifier: "SBCoverSheetWindow").descendants(matching: .any).matching(ours).count
            if all > hidden { return true }
            Duo.pump(0.25)
        } while Date() < deadline
        return false
    }

    static func clear() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
    }
}

/// A value set from UserNotifications' callback queue and read on the main thread.
private nonisolated final class StatusBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: String?
    func set(_ value: String) { lock.withLock { stored = value } }
    var value: String? { lock.withLock { stored } }
}
#endif

/// A person request's watchdog. The helper's wait for a person is a loop on the main thread; if it
/// stops coming round for `limit` seconds (a call into SpringBoard or the notification service
/// that doesn't return), the request is ended from a background thread: DUOBRIDGE-HUMAN-TIMEOUT
/// with a "reason", and on a phone its notice removed, so nobody waits on a test that stopped
/// answering. Should the main thread come back, the request throws XCTSkip("blocked: …").
/// Exactly one of DONE, TIMEOUT and the watchdog's TIMEOUT is printed per request.
private nonisolated final class RequestWatch: @unchecked Sendable {
    /// One turn of the loop takes under a second; posting and looking for the banner up to 4 s.
    static let limit: TimeInterval = 20

    private let lock = NSLock()
    private var beat = Date()
    private var doing = "waiting"
    private var ended = false
    private var reason: String?
    private let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))

    init(id: String, action: String) {
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in
            guard let self, let why = self.overdue() else { return }
            Duo.emit("DUOBRIDGE-HUMAN-TIMEOUT", ["id": id, "action": action, "reason": why])
            #if !targetEnvironment(simulator)
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [PhoneBanner.identifier])
            #endif
        }
        timer.resume()
    }

    /// The loop came round; `doing` says what it does next, for the reason if it gets stuck there.
    func alive(_ doing: String) {
        lock.withLock {
            beat = Date()
            self.doing = doing
        }
    }

    /// Why the watchdog ended the request, or nil while it hasn't.
    var stalled: String? {
        lock.withLock { reason }
    }

    /// Before printing DONE or TIMEOUT: nil when the request may still end that way (the watchdog
    /// then stays quiet), else the watchdog's reason (it has printed already).
    func claim() -> String? {
        lock.withLock {
            if let reason { return reason }
            ended = true
            return nil
        }
    }

    func cancel() {
        timer.cancel()
    }

    private func overdue() -> String? {
        lock.withLock {
            guard !ended, Date().timeIntervalSince(beat) > RequestWatch.limit else { return nil }
            ended = true
            let why = "the test stopped answering while \(doing) (nothing for \(Int(RequestWatch.limit)) s), so nothing can confirm the step"
            reason = why
            return why
        }
    }
}

#if targetEnvironment(simulator)
// The HID event layout and the CoreMotion read-back below are adapted from artemnovichkov/hinge:
//
//   MIT License. Copyright (c) 2026 Artem Novichkov
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
//   and associated documentation files (the "Software"), to deal in the Software without
//   restriction, including without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
//   Software is furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all copies or
//   substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
//   BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
//   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
//   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

/// Older simulators (no public hinge route): the vendor HID event that Device Hub's Duo controls send (page
/// 0xFF61, usage 0x5B), posted from the test runner, and CoreMotion's read-back. All private; see
/// DuoBridge's docs/undocumented-apis.md. Compiled for the simulator only.
@MainActor
private enum SimulatorHID {
    private typealias CreateClient = @convention(c) (CFAllocator?, Int32, CFDictionary?) -> UnsafeMutableRawPointer?
    private typealias CreateEvent = @convention(c) (CFAllocator?, UInt64, UInt32, UInt32, UInt32,
                                                    UnsafePointer<UInt8>?, CFIndex, UInt32) -> UnsafeMutableRawPointer?
    private typealias Dispatch = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Void
    private typealias Serialize = @convention(c) (CFTypeRef, CFOptionFlags) -> Unmanaged<CFData>?
    private typealias IsAvailable = @convention(c) (AnyObject, Selector) -> Bool
    private typealias StartAngles = @convention(c) (AnyObject, Selector, OperationQueue,
                                                    @convention(block) (AnyObject?) -> Void) -> Void
    private typealias StartStates = @convention(c) (AnyObject, Selector, OperationQueue,
                                                    @convention(block) (AnyObject?, NSError?) -> Void) -> Void
    private typealias Stop = @convention(c) (AnyObject, Selector) -> Void

    private struct IOKit {
        let createClient: CreateClient
        let createEvent: CreateEvent
        let dispatch: Dispatch
        let serialize: Serialize
    }

    private static let iokit: IOKit? = {
        guard let handle = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW),
              let createClient = dlsym(handle, "IOHIDEventSystemClientCreateWithType"),
              let createEvent = dlsym(handle, "IOHIDEventCreateVendorDefinedEvent"),
              let dispatch = dlsym(handle, "IOHIDEventSystemClientDispatchEvent"),
              let serialize = dlsym(handle, "IOCFSerialize") else { return nil }
        return IOKit(createClient: unsafeBitCast(createClient, to: CreateClient.self),
                     createEvent: unsafeBitCast(createEvent, to: CreateEvent.self),
                     dispatch: unsafeBitCast(dispatch, to: Dispatch.self),
                     serialize: unsafeBitCast(serialize, to: Serialize.self))
    }()

    static var hingeAvailable: Bool { iokit != nil && available("CMAngleManager") != nil }

    static func sendAngle(_ degrees: Double) {
        send(source: "hinge-slider-control", type: "range", value: NSNumber(value: degrees))
    }

    /// Sends the orientation and resends it each second until CoreMotion reports it. Then once
    /// more: BackBoard's orientation (UIDevice.orientation) trails the Duo's by one event.
    static func rotate(to target: Duo.Orientation, timeout: TimeInterval) throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: Duo.Orientation?
        while Date() < deadline {
            send(source: "orientation-picker-control", type: "enum", value: target.rawValue as NSString)
            let resend = Date().addingTimeInterval(1)
            while Date() < min(resend, deadline) {
                last = readOrientation()
                if last == target {
                    send(source: "orientation-picker-control", type: "enum", value: target.rawValue as NSString)
                    return
                }
                Duo.pump(0.1)
            }
        }
        throw Duo.Failure("the device orientation reads \(last?.rawValue ?? "unknown") after asking for \(target.rawValue)")
    }

    private static func send(source: String, type: String, value: NSObject) {
        guard let iokit, let client = iokit.createClient(nil, 4, nil) else { return }
        defer {
            usleep(20_000)  // let the event leave before the client goes away
            Unmanaged<AnyObject>.fromOpaque(client).release()
        }
        let payload: NSDictionary = [
            "provider": "com.apple.Virtualization.VirtualMachines", "source": source, "type": type, "value": value,
        ]
        guard let data = iokit.serialize(payload, 1)?.takeRetainedValue(),
              let event = iokit.createEvent(nil, mach_absolute_time(), 0xFF61, 0x5B, 0, CFDataGetBytePtr(data),
                                            CFDataGetLength(data), 0) else { return }
        iokit.dispatch(client, event)
        Unmanaged<AnyObject>.fromOpaque(event).release()
    }

    /// CMAngleManager's first update (private CoreMotion; the source UIKit's UIHinge reads).
    static func readAngle() -> Double? {
        guard let manager = available("CMAngleManager")?.init() else { return nil }
        var angle: Double?
        let handler: @convention(block) (AnyObject?) -> Void = { reading in
            guard angle == nil, let reading = reading as? NSObject else { return }
            if reading.responds(to: NSSelectorFromString("isAngleValid")),
               (reading.value(forKey: "angleValid") as? NSNumber)?.boolValue == false { return }
            angle = (reading.value(forKey: "angleDegrees") as? NSNumber)?.doubleValue
        }
        let start = NSSelectorFromString("startAngleUpdatesToQueue:handler:")
        let stop = NSSelectorFromString("stopAngleUpdates")
        guard manager.responds(to: start), manager.responds(to: stop) else { return nil }
        unsafeBitCast(manager.method(for: start), to: StartAngles.self)(manager, start, .main, handler)
        wait(until: { angle != nil }, seconds: 3)
        unsafeBitCast(manager.method(for: stop), to: Stop.self)(manager, stop)
        return angle
    }

    /// CMDeviceStateManager's first update; propertyA is numbered like UIDeviceOrientation.
    static func readOrientation() -> Duo.Orientation? {
        guard let manager = available("CMDeviceStateManager")?.init() else { return nil }
        var value: Int?
        let handler: @convention(block) (AnyObject?, NSError?) -> Void = { event, _ in
            guard value == nil, let event = event as? NSObject else { return }
            value = (event.value(forKey: "propertyA") as? NSNumber)?.intValue
        }
        let start = NSSelectorFromString("startUpdatesToQueue:withHandler:")
        let stop = NSSelectorFromString("stopUpdates")
        guard manager.responds(to: start), manager.responds(to: stop) else { return nil }
        unsafeBitCast(manager.method(for: start), to: StartStates.self)(manager, start, .main, handler)
        wait(until: { value != nil }, seconds: 3)
        unsafeBitCast(manager.method(for: stop), to: Stop.self)(manager, stop)
        return value.flatMap { UIDeviceOrientation(rawValue: $0) }.flatMap(Duo.Orientation.init)
    }

    private static func available(_ name: String) -> NSObject.Type? {
        guard let cls = NSClassFromString(name) as? NSObject.Type, let meta = object_getClass(cls) else { return nil }
        let selector = NSSelectorFromString("isAvailable")
        guard class_respondsToSelector(meta, selector) else { return nil }
        let isAvailable = unsafeBitCast(class_getMethodImplementation(meta, selector), to: IsAvailable.self)
        return isAvailable(cls as AnyObject, selector) ? cls : nil
    }

    private static func wait(until condition: () -> Bool, seconds: TimeInterval) {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline { Duo.pump(0.02) }
    }
}
#endif

// BEGIN DUO DECISIONS
// The helper's decisions from readings, in Foundation and CoreGraphics only, so that
// scripts/helper-decisions-test.mjs can compile this region on a Mac and replay readings measured
// on the real iPhone Duo (docs/research.md, 2026-11-17) through it. Orientations are their raw
// values: "portrait", "landscape-left" (the inner display upright), "landscape-right".
import CoreGraphics

enum DuoDecisions {
    /// The Duo's panels in points: the cover 466×678, the inner 669×951 (measured on simulators and
    /// on the phone). A window is on the inner panel when its shorter side is past the midpoint;
    /// smaller frames only appear while the fold animates.
    enum Panel: Equatable, CustomStringConvertible {
        case outer, inner

        init?(window: CGRect) {
            let short = min(window.width, window.height)
            guard short >= 400 else { return nil }
            self = short >= 568 ? .inner : .outer
        }

        /// Whether a UI turned for `orientation` is portrait-shaped on this panel (the inner panel
        /// is mounted a quarter turn round).
        func portraitUI(_ orientation: String) -> Bool {
            (self == .outer) == (orientation == "portrait")
        }

        var description: String { self == .outer ? "outer" : "inner" }
    }

    /// Whether a turn to `target` is done. With the app's window, by its shape on its panel. Without
    /// one (none passed, or none read while a panel swaps), by the device orientation, except under
    /// the phone's logic when an app was passed: on a phone that reading can repeat what was set
    /// or how the phone is held rather than how the app faces, so the turn isn't done until the
    /// window is read.
    static func turned(to target: String, window: CGRect?, appPassed: Bool, deviceOrientation: String?, phoneLogic: Bool) -> Bool {
        if let window, let panel = Panel(window: window) {
            return (window.width < window.height) == panel.portraitUI(target)
        }
        if phoneLogic && appPassed { return false }
        return deviceOrientation == target
    }

    /// Whether the app's window, once steady, is acceptable: on `panel` (any when nil) and, when
    /// `turnedFor` is given, shaped the way that orientation turns its panel. After a hinge move
    /// under the phone's logic no orientation is given: the UI needn't follow how a phone is held.
    static func windowAccepted(_ window: CGRect, panel want: Panel?, turnedFor orientation: String?) -> Bool {
        guard let panel = Panel(window: window), want == nil || panel == want else { return false }
        return orientation.map { (window.width < window.height) == panel.portraitUI($0) } ?? true
    }

    /// The hinge angle at or above which an open Duo counts as kept open during a person's turn,
    /// the same as the host's (docs/human-steps.md).
    static let keptOpenDegrees = 150.0

    /// During a person's turn, the posture it must keep ("folded" or "flat") against the hinge and
    /// the posture read now ("folded", "half-open", "flat"): nil while it holds (open: 150° or
    /// more, or the inner panel where no angle reads), else what to tell the person, in words.
    /// The kind ("closed", "part-open", "opened") decides whether the banner changes; the words
    /// carry the angle as read now.
    static func turnPostureLost(keep: String, angle: Double?, posture: String) -> (kind: String, words: String)? {
        if keep == "flat" {
            if let angle, angle >= keptOpenDegrees { return nil }
            if angle == nil, posture == "flat" { return nil }
            if posture == "folded" { return ("closed", "Turned, but the Duo is closed, not flat. Please open it fully again, flat like a tablet, and don't bend it") }
            let state = angle.map { "at \(Int($0.rounded()))°" } ?? "part open"
            return ("part-open", "Turned, but the Duo is \(state), not flat. Please open it fully again, flat like a tablet, and don't bend it")
        }
        guard posture != "folded" else { return nil }
        return ("opened", "Turned, but the Duo is open\(angle.map { " at \(Int($0.rounded()))°" } ?? ""), not closed. Please close it again and keep it closed")
    }

    /// Where a person's request stands, read each turn of the wait.
    enum Progress {
        case notYet
        case done
        /// Done in part and contradicted in part (turned, but no longer flat): said to the person
        /// in these words, and never done while it lasts.
        case mismatch(kind: String, words: String)
        /// Can't be done as things are (turned, but the app doesn't turn): the request ends blocked.
        case cannot(String)
    }

    /// What the phone banner says on a pass of the wait, as a kind ("request" or a kind of
    /// mismatch) and its text: the request's words while it isn't done, a mismatch's own words
    /// while one lasts. Nil on a pass that ends the request (done, or can't be done), so no last
    /// post or reminder goes out on the way out.
    static func bannerText(_ progress: Progress, request: String) -> (kind: String, text: String)? {
        switch progress {
        case .notYet: return ("request", request)
        case .mismatch(let kind, let words): return (kind, words)
        case .done, .cannot: return nil
        }
    }

    /// The phone banner during a person's request: what was last posted, and when.
    struct BannerState: Sendable {
        var postedKind: String?
        var postedAt: Double = -Double.infinity
    }

    enum BannerAction: Equatable {
        case none
        /// Post the current text.
        case post
        /// Post it, and print one MISMATCH line: a new kind of mismatch.
        case postAndSay
    }

    /// Whether to post the banner's current text (`kind` is "request" or a kind of mismatch; `now`
    /// in seconds). A post when the kind changes or as the reminder (`reminder` seconds after the
    /// last), never two within `gap` seconds; a kind that changed within that window goes out when
    /// it ends, as it is then. A changed angle alone never posts.
    static func bannerAction(_ state: inout BannerState, now: Double, kind: String, reminder: Double = 30, gap: Double = 10) -> BannerAction {
        let changed = kind != state.postedKind
        guard changed || now - state.postedAt >= reminder, now - state.postedAt >= gap else { return .none }
        state.postedKind = kind
        state.postedAt = now
        return changed && kind != "request" ? .postAndSay : .post
    }

    /// A person's turn to `orientation` ("portrait" or a landscape value), in words: what must stay
    /// true first, then the whole phone rotated, never a word that reads as bending it or standing
    /// it up (a person once bent the open Duo like a laptop for "stands upright", 2026-11-18). The
    /// host says the same (testrun.ts, human.ts); helper-decisions-test.mjs and device-selftest.mjs
    /// pin the same literals, so a one-sided edit fails.
    static func turnWords(to orientation: String, folded: Bool) -> String {
        if folded {
            return orientation == "portrait"
                ? "Please keep the Duo closed. Rotate the whole phone a quarter turn back, from wide to tall"
                : "Please keep the Duo closed. Rotate the whole phone a quarter turn, from tall to wide"
        }
        return orientation == "portrait"
            ? "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn back, from tall to wide. Don't bend it"
            : "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn, from wide to tall. Don't bend it"
    }

    /// What DuoBridge says, once per run, when a request's banner seems hidden by a Focus.
    static let focusHintWords = "The request was posted on the phone but isn't showing on its screen. A Focus may be hiding it: allow DuoBridge's test apps in that Focus, or turn it off."

    /// Whether to say `focusHintWords` now: the request's banner was posted with the permission
    /// granted ("authorized"; any other state has its own words, and a provisional permission
    /// never shows banners), it hasn't been seen on screen in the `after` seconds since its first
    /// post (`sinceFirstPost`, nil before any post), the request is still waiting, and it hasn't
    /// been said in this run. Only ever words for the person: never a failure.
    static func focusHint(permission: String?, sinceFirstPost: Double?, seen: Bool, waiting: Bool, said: Bool, after: Double = 15) -> Bool {
        guard !said, waiting, !seen, permission == "authorized", let sinceFirstPost else { return false }
        return sinceFirstPost >= after
    }

    /// Whether the app's own size ("669x951") says it turned for `target`, on the panel the window
    /// is on (or the panel that size fits); nil when it can't be told (no size, or no panel).
    static func appTurned(size text: String?, to target: String, window: CGRect?) -> Bool? {
        let parts = text?.split(separator: "x").compactMap { Double($0) } ?? []
        guard parts.count == 2 else { return nil }
        let size = CGSize(width: parts[0], height: parts[1])
        guard let panel = window.flatMap(Panel.init(window:)) ?? Panel(window: CGRect(origin: .zero, size: size)) else { return nil }
        return (size.width < size.height) == panel.portraitUI(target)
    }

    /// Whether the device's own orientation now reads a different one of its four upright values
    /// than at the start, in either direction, whatever frame it is read in; false when either is
    /// unknown (face up or down).
    static func deviceTurned(from start: String?, to now: String?) -> Bool {
        guard let start, let now else { return false }
        return start != now
    }
}
// END DUO DECISIONS
