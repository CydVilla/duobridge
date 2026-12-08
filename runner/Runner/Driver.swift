import UIKit
import UserNotifications
import XCTest

/// Runs one command at a time on the main thread. Only apps in the allowlist are read or touched;
/// SpringBoard is consulted only to notice system alerts, and read only when the caller asks.
@MainActor
final class Driver {
    let config: RunnerConfig
    private(set) var stopRequested = false
    /// The allowlisted app commands act on when they don't name one.
    private var target: String
    private let refs = RefTable()
    private var lastScreen: Screen?
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    init(config: RunnerConfig) {
        self.config = config
        self.target = config.allow[0]
        ShareSheetProcess.readThrough = config.readThrough
    }

    func handle(command: String, body: Data) -> HTTPResponse {
        let started = Date()
        _ = IssueSink.shared.take()
        Watch.shared.startCommand(command)
        #if DEBUG && targetEnvironment(simulator)
        if config.testHooks { E2EStall.atStart(command) }
        #endif
        do {
            let args = try Args(body)
            // Tests only: read frames as XCUITest gives them, so the end-to-end check can see the
            // tap check refuse a point outside the view that holds the element.
            Reader.remapRemoteViews = !(config.testHooks && args.bool("rawFrames") == true)
            // Tests only: read the share sheet as a phone shows it (see Reader.ShareRoute).
            Reader.shareRoute = config.testHooks ? Reader.ShareRoute(rawValue: args.string("shareRoute") ?? "auto") ?? .auto : .auto
            defer {
                Reader.remapRemoteViews = true
                Reader.shareRoute = .auto
            }
            var result = try run(command, args)
            let issues = IssueSink.shared.take()
            if !issues.isEmpty {
                throw RunnerError(500, "xctest", issues.joined(separator: "\n"))
            }
            result["ok"] = true
            result["ms"] = milliseconds(since: started)
            return .json(result)
        } catch let error as RunnerError {
            var reply: [String: Any] = [
                "ok": false,
                "error": ["code": error.code, "message": error.message],
                "ms": milliseconds(since: started),
            ]
            for (key, value) in error.extra { reply[key] = value }
            let issues = IssueSink.shared.take()
            if !issues.isEmpty { reply["xctest"] = issues }
            return .json(reply, status: error.status)
        } catch {
            return .json(["ok": false, "error": ["code": "internal", "message": "\(error)"]], status: 500)
        }
    }

    private func run(_ command: String, _ a: Args) throws -> [String: Any] {
        via = a.string("via") ?? "window"
        guard ["app", "window", "element"].contains(via) else { throw RunnerError.badRequest("via must be app, window or element.") }
        switch command {
        case "info": return info()
        case "apps": return ["apps": config.allow.map { ["bundleId": $0, "state": stateName(XCUIApplication(bundleIdentifier: $0).state)] }]
        case "app": return try app(a)
        case "snapshot": return try snapshot(a)
        case "tap": return try gesture(a, kind: command) { $0.tap() } element: { $0.tap() }
        case "double-tap": return try gesture(a, kind: command) { $0.doubleTap() } element: { $0.doubleTap() }
        case "long-press":
            // A long press is held where it lands; it can't become a system edge gesture.
            let duration = min(max(a.double("duration") ?? 1.0, 0.1), 10)
            return try gesture(a, kind: command) { $0.press(forDuration: duration) } element: { $0.press(forDuration: duration) }
        case "swipe": return try swipe(a)
        case "scroll": return try scroll(a)
        case "type": return try type(a)
        case "press": return try press(a)
        case "wait": return try wait(a)
        case "alert": return try alert(a)
        case "screenshot": return try screenshot(a)
        case "notify": return try PhoneNotices.handle(a, springboard: springboard)
        case "guard": return guardInfo()
        #if targetEnvironment(simulator)
        case "e2e-overlay": return try e2eOverlay(a)
        #endif
        #if DEBUG && targetEnvironment(simulator)
        case "e2e-hang":
            // Tests only (DUOBRIDGE_E2E=1, Debug simulator builds): holds the main thread, as a hung
            // XCUITest call would, so the watchdog and the host's recovery can be seen to work. With
            // `arm`, nothing is held now: the next command of that name stalls instead, inside its
            // SpringBoard query named like `section` (or a stand-in for one), or, with `notices`,
            // the next call into the notification service (see E2EStall).
            guard config.testHooks else { throw RunnerError(404, "unknown-command", "Unknown command \"e2e-hang\".") }
            let seconds = min(max(a.double("seconds") ?? 60, 1), 1800)
            if a.bool("notices") == true || a.string("arm") != nil {
                E2EStall.arm(command: a.string("arm"), section: a.string("section"), notices: a.bool("notices") == true, seconds: seconds)
                return ["armed": a.string("arm") ?? "notices", "section": a.string("section") ?? NSNull(), "seconds": seconds]
            }
            Thread.sleep(forTimeInterval: seconds)
            return ["held": true]
        #endif
        case "shutdown":
            stopRequested = true
            // A request the host couldn't clear in time (it gave up, or its clear was cut short)
            // mustn't stay in Notification Center after the session: the runner's own notices go
            // (waited for up to 2 s; a service that doesn't answer doesn't hold the shutdown).
            let removed: Bool? = NoticeService.ask(2) { center, done in
                center.removeAllPendingNotificationRequests()
                center.removeAllDeliveredNotifications()
                done(true)
            }
            return ["stopping": true, "noticesRemoved": removed == true]
        default:
            throw RunnerError(404, "unknown-command", "Unknown command \"\(command)\".")
        }
    }

    // MARK: - Scope

    private func allowed(_ bundleId: String) throws -> String {
        guard config.allow.contains(bundleId), !RunnerConfig.isNeverAutomated(bundleId) else {
            throw RunnerError(403, "not-allowed", "\(bundleId) is not in this session's allowlist (\(config.allow.joined(separator: ", "))).")
        }
        return bundleId
    }

    private func targetApp(_ a: Args) throws -> (String, XCUIApplication) {
        let id = try allowed(a.string("bundleId") ?? target)
        return (id, XCUIApplication(bundleIdentifier: id))
    }

    private func requireFrontmost(_ id: String, _ app: XCUIApplication) throws {
        let state = app.state
        guard state == .runningForeground else {
            throw RunnerError(409, "not-frontmost", "\(id) is not in front (\(stateName(state))). Activate it first.")
        }
    }

    /// Coordinates land on whatever is in front, so actions stop while a system alert covers the app.
    private func requireNoSystemAlert() throws {
        if outside("the check for a system alert", { springboard.alerts.firstMatch.exists }) {
            throw RunnerError(409, "system-alert", "A system alert is in front of the app. Read it with alert (system: true), then tap one of its buttons.")
        }
    }

    /// A sheet or an alert on top in the app's own tree: the app's, or one the system puts there,
    /// such as the "Save Password?" sheet iOS can show once a screen with a filled password
    /// field is left (seen on an iPhone Duo simulator, 2026-11-17). It takes every touch, and
    /// what is under it can't be read while it shows. Counted while it comes up too, when a read
    /// can find it with nothing of it visible yet.
    static func cover(in screen: Screen) -> Element? {
        screen.elements.last { $0.type == .sheet || $0.type == .alert }
    }

    /// What a sheet or alert says: its title, its texts and its buttons' labels. Read to name it in
    /// a refusal and to recognise one that `Guarded` covers; nothing of it is kept. Nothing read
    /// through the share sheet's own process is put into words: its cells carry the names of the
    /// people it suggests (review M2).
    private func coverWords(_ cover: Element, in screen: Screen) -> (title: String, texts: [String], buttons: [String]) {
        let inside = screen.elements.filter { !$0.fromProcess && Reader.isAncestor(cover.index, of: $0.index, in: screen.elements) && !$0.label.isEmpty }
        let title = cover.fromProcess ? "" : cover.label
        return (title, inside.filter { $0.type == .staticText && $0.label != title }.map(\.label), inside.filter { $0.type == .button }.map(\.label))
    }

    /// `"Save Password?" (buttons: Not Now, Save)`, and whether it is a sheet or an alert.
    private func coverLine(_ cover: Element, in screen: Screen) -> (kind: String, line: String) {
        let words = coverWords(cover, in: screen)
        let title = cover.fromProcess ? "(in the share sheet)" : words.title.isEmpty ? "untitled" : "\"\(words.title)\""
        return (cover.type == .sheet ? "sheet" : "alert", title + (words.buttons.isEmpty ? "" : " (buttons: \(words.buttons.joined(separator: ", ")))"))
    }

    /// While such a sheet or alert shows, an action is refused unless its target is part of it
    /// (one of its buttons, say): a touch anywhere else would land on it or dismiss it. On a phone,
    /// inside one that guards the person's passwords, account or money, only its dismissing
    /// button may be touched (see `Guarded`).
    private func requireNotCovered(_ a: Args, kind: String, _ screen: Screen) throws {
        guard let cover = Driver.cover(in: screen) else { return }
        let elements = screen.elements
        let inside = { (e: Element) in e.index == cover.index || Reader.isAncestor(cover.index, of: e.index, in: elements) }
        var target: Element?
        switch try? Target.parse(a) {
        case .ref(let ref, _)?: target = elements.first { $0.ref == ref }.flatMap { inside($0) ? $0 : nil }
        case .selector(let selector)?: target = (try? find(selector, in: screen)).flatMap { inside($0) ? $0 : nil }
        case .point(let point)?:
            target = cover.visibleFrame.contains(point)
                ? elements.last { inside($0) && $0.type == .button && $0.visibleFrame.contains(point) } ?? cover : nil
        case nil:
            // Typing or a key with no target goes to the focused field, which may be in it.
            if kind == "type" || (kind == "press" && a.string("key") != "back") { target = elements.first(where: \.focused).flatMap { inside($0) ? $0 : nil } }
        }
        let (what, line) = coverLine(cover, in: screen)
        guard let target else {
            throw RunnerError(409, "covered", "A \(what), \(line), is in front of the app and takes every touch; nothing was done. "
                + "Read it with alert, then tap one of its buttons.",
                extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
        }
        let words = coverWords(cover, in: screen)
        if guardsMoney, let guarded = Guarded.what(title: words.title, texts: words.texts, buttons: words.buttons),
           !(target.type == .button && Guarded.dismisses(target.label)) {
            throw Guarded.refusal(line, guarded)
        }
    }

    /// Whether `Guarded` applies: on a phone always; on a simulator only with the end-to-end
    /// check's test hooks on, so that check can see it work.
    private var guardsMoney: Bool {
        #if targetEnvironment(simulator)
        return config.testHooks
        #else
        return true
        #endif
    }

    /// Fails the step when Notification Center, Control Center, the app switcher or Spotlight is
    /// over the app (the app is then suspended behind it), after bringing the allowed app back to
    /// the front (safe: it is ours to show). Checked before "is the app in front", so an overlay is
    /// named as what it is.
    private func requireNoOverlay(_ id: String, during kind: String?) throws {
        guard let overlay = systemOverlay(front: id) else { return }
        XCUIApplication(bundleIdentifier: id).activate()
        // The overlay takes a moment to go once the app is back (about a second on the simulator).
        var cleared = false
        let deadline = Date(timeIntervalSinceNow: 4)
        while !cleared, Date() < deadline {
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
            cleared = systemOverlay(front: id) == nil
        }
        throw RunnerError(409, "system-overlay", "\(overlay) \(kind.map { "opened over the app during \($0)" } ?? "was showing over the app"); "
            + "nothing was done or read. " + (cleared ? "The app was brought back to the front, which closed it."
                : "It is still showing; it closes when the app is activated again or the person swipes it away."))
    }

    /// Notification Center, Control Center, the app switcher or Spotlight over the app, by name, or
    /// nil. Found by asking SpringBoard only whether these containers exist, by identifier (seen on
    /// the iPhone Duo simulator, iOS 27.1: `combined-list-view` while Notification Center shows,
    /// `cc-root-folder-view` while Control Center does). This code reads nothing of SpringBoard
    /// beyond these markers' existence (XCTest fetches the tree to answer the query); no label,
    /// value or text of it is read or kept. Apps sit in SpringBoard's switcher window as
    /// cards (`card:<bundle id>`) even while one is simply in front (the front app's card is
    /// full-screen, and recently used apps keep theirs), so the switcher counts as showing only when
    /// the front app's card is shrunk: of a card, only its frame is read.
    func systemOverlay(front: String? = nil) -> String? {
        outside("the check for Notification Center, Control Center, the app switcher and Spotlight") {
            if XCUIApplication(bundleIdentifier: "com.apple.Spotlight").state == .runningForeground { return "Spotlight" }
            let marks = springboard.descendants(matching: .any).matching(NSPredicate(
                format: "identifier == 'combined-list-view' OR identifier == 'cc-root-folder-view' OR identifier BEGINSWITH %@", "card:\(front ?? "")"))
            let screen = springboard.frame
            var shrunk = false
            for mark in marks.allElementsBoundByIndex {
                switch mark.identifier {
                case "combined-list-view": return "Notification Center"
                case "cc-root-folder-view": return "Control Center"
                default:
                    let frame = mark.frame
                    if frame.width < screen.width * 0.9 || frame.height < screen.height * 0.9 { shrunk = true }
                }
            }
            return shrunk ? "The app switcher" : nil
        }
    }

    /// No swipe, scroll or drag starts this close to a screen edge, where the system's own gestures
    /// begin (Notification Center from the top, Control Center from the top right, the home
    /// indicator and app switcher from the bottom, Back from the left).
    static let edgeInset: CGFloat = 40

    private func requireAwayFromEdges(_ point: CGPoint, in screen: Screen) throws {
        let safe = screen.window.insetBy(dx: Driver.edgeInset, dy: Driver.edgeInset)
        guard safe.contains(point) else {
            throw RunnerError(400, "edge-gesture", "(\(Int(point.x)),\(Int(point.y))) is within \(Int(Driver.edgeInset)) pt of a screen edge, "
                + "where the system's own gestures start; DuoBridge starts no gesture there.")
        }
    }

    #if targetEnvironment(simulator)
    /// Tests only, on a simulator whose session was started with DUOBRIDGE_E2E=1: opens
    /// Notification Center ("open", a drag down from the top edge, which no command does
    /// otherwise) or Control Center ("control"), or only looks ("look"), so the end-to-end check
    /// can see the overlay guard work. Compiled for simulators only.
    private func e2eOverlay(_ a: Args) throws -> [String: Any] {
        guard config.testHooks else {
            throw RunnerError(404, "unknown-command", "Unknown command \"e2e-overlay\".")
        }
        let window = springboard.frame
        let origin = springboard.coordinate(withNormalizedOffset: .zero)
        let point = { (x: CGFloat, y: CGFloat) in origin.withOffset(CGVector(dx: x, dy: y)) }
        let action = a.string("action") ?? "open"
        switch action {
        case "open", "control":
            // Notification Center from the top middle; Control Center from the top right.
            let x = action == "control" ? window.width - 4 : window.midX
            point(x, 2).press(forDuration: 0.05, thenDragTo: point(x, window.height * 0.7), withVelocity: .fast, thenHoldForDuration: 0.1)
        case "switcher":
            // The app switcher: up from the bottom edge, slowly, and hold.
            point(window.midX, window.height - 2).press(forDuration: 0.05, thenDragTo: point(window.midX, window.height * 0.55),
                                                        withVelocity: .slow, thenHoldForDuration: 1.2)
        case "spotlight":
            // Search: Notification Center first, then down again inside it.
            point(window.midX, 2).press(forDuration: 0.05, thenDragTo: point(window.midX, window.height * 0.7), withVelocity: .fast, thenHoldForDuration: 0.1)
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 1.5))
            point(window.midX, window.height * 0.3).press(forDuration: 0.05, thenDragTo: point(window.midX, window.height * 0.8),
                                                          withVelocity: .default, thenHoldForDuration: 0.1)
        case "look":
            break
        default:
            throw RunnerError.badRequest("action must be open, control, switcher, spotlight or look.")
        }
        if action != "look" { _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 1.5)) }
        return ["overlay": systemOverlay(front: target) ?? NSNull()]
    }
    #endif

    /// For the host: which allowed app is in front, and whether anything of the system covers it.
    private func guardInfo() -> [String: Any] {
        let front = frontmostAllowed()
        return ["front": front ?? NSNull(), "overlay": systemOverlay(front: front ?? target) ?? NSNull(),
                "alert": outside("the check for a system alert") { springboard.alerts.firstMatch.exists },
                "banner": PhoneNotices.anyBanner(springboard: springboard),
                "bannerByMarkers": PhoneNotices.anyBanner(springboard: springboard, includingOurs: false)]
    }

    // MARK: - Reading

    private func read(_ id: String, _ app: XCUIApplication) throws -> Screen {
        var screen = try Reader.read(app, bundleId: id)
        refs.assign(&screen)
        lastScreen = screen
        return screen
    }

    private func render(_ screen: Screen, _ a: Args) -> String {
        let full = a.bool("full") ?? false
        return Render.screen(screen, full: full, frames: a.bool("frames") ?? true, maxLines: a.int("maxLines") ?? (full ? 3000 : 400))
    }

    private func snapshot(_ a: Args) throws -> [String: Any] {
        let (id, app) = try targetApp(a)
        try requireFrontmost(id, app)
        let screen = try read(id, app)
        let text = render(screen, a)
        return [
            "bundleId": id,
            "generation": screen.generation,
            "snapshot": text,
            "readMs": screen.readMs,
            "elements": screen.elements.count,
            "shown": screen.shownVisible.count,
            "bytes": text.utf8.count,
        ]
    }

    // MARK: - Apps

    private func app(_ a: Args) throws -> [String: Any] {
        let action = try a.requireString("action")
        let id = try allowed(a.string("bundleId") ?? target)
        let app = XCUIApplication(bundleIdentifier: id)
        switch action {
        case "launch":
            app.launchArguments = a.strings("arguments") ?? []
            app.launchEnvironment = a.stringMap("environment") ?? [:]
            app.launch()
            target = id
        case "activate":
            app.activate()
            target = id
        case "open":
            // A link opened in this app itself (XCUIApplication.open, public since iOS 16.4), never
            // handed to whichever app claims it. http and https only: other schemes can call,
            // message or pay.
            let text = try a.requireString("url")
            guard let url = URL(string: text), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https", url.host != nil else {
                throw RunnerError.badRequest("url must be an http or https link.")
            }
            app.open(url)
            target = id
        case "terminate":
            app.terminate()
        case "state":
            break
        case "background":
            // DuoBridge's own host app comes forward (it is the UI test's target app and shows
            // nothing); the app must then read back as being in the background.
            guard app.state == .runningForeground else {
                throw RunnerError(409, "not-frontmost", "\(id) isn't in front (\(stateName(app.state))); nothing to send to the background.")
            }
            let host = XCUIApplication()
            host.activate()
            let deadline = Date(timeIntervalSinceNow: 10)
            while app.state == .runningForeground, Date() < deadline {
                _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.2))
            }
            let state = app.state
            guard state != .runningForeground else {
                throw RunnerError(500, "no-effect", "\(id) is still in front 10 s after DuoBridge's own app was brought forward.")
            }
            return ["bundleId": id, "action": "background", "state": stateName(state), "front": host.state == .runningForeground ? "DuoBridge's host app" : "unknown", "target": target]
        default:
            throw RunnerError.badRequest("action must be launch, activate, open, terminate, state or background.")
        }
        let state = app.state
        var result: [String: Any] = ["bundleId": id, "state": stateName(state), "target": target]
        if action == "open" { result["action"] = "open" }
        if action == "launch" || action == "activate" || action == "open" {
            guard state == .runningForeground else {
                throw RunnerError(500, "not-frontmost", "\(id) didn't come to the front (\(stateName(state))).")
            }
            let screen = try read(id, app)
            result["generation"] = screen.generation
            result["snapshot"] = render(screen, a)
        } else if action == "terminate", state != .notRunning {
            throw RunnerError(500, "still-running", "\(id) is still \(stateName(state)) after terminate.")
        }
        return result
    }

    // MARK: - Actions

    /// Checks the app is in front with nothing covering it, reads it, acts, waits for the UI to
    /// settle, reads it again and returns what changed (and, when asked, whether `expect` held).
    private func perform(_ a: Args, kind: String, _ act: (String, XCUIApplication, Screen) throws -> [String: Any]) throws -> [String: Any] {
        let (id, app) = try targetApp(a)
        try requireNoOverlay(id, during: nil)
        try requireFrontmost(id, app)
        try requireNoSystemAlert()
        // While a request to the person is on the phone, its banner can cover the top of the screen.
        let bannerWait = PhoneNotices.waitForBannerToLeave(springboard: springboard)
        let t0 = Date()
        let before = try read(id, app)
        try requireNotCovered(a, kind: kind, before)
        let t1 = Date()
        // From here a stuck query may come after a touch: the host then says it may have happened.
        Watch.shared.acting()
        var action = try act(id, app, before)
        action["kind"] = kind
        let t2 = Date()
        var result: [String: Any] = ["action": action, "bundleId": id]
        if bannerWait > 0 { result["bannerWaitMs"] = bannerWait }
        let state = app.state
        if state != .runningForeground {
            result["state"] = stateName(state)
            result["changed"] = true
            result["evidence"] = "state"
            result["diff"] = "\(id) left the front (\(stateName(state)))."
            result["timing"] = ["readBeforeMs": ms(t0, t1), "actMs": ms(t1, t2)]
            return result
        }
        // Never act on or read what the system put over the app.
        try requireNoOverlay(id, during: kind)
        var after = try settle(id, app, enabled: a.bool("settle") ?? true)
        if let expect = a.object("expect") {
            result["expect"] = try evaluate(Args(raw: expect), id: id, app: app, defaultTimeout: 3)
            // What the condition waited for may have appeared after the UI first settled.
            if app.state == .runningForeground { after = try read(id, app) }
        }
        if app.state == .runningForeground, keyboardWithoutFocus(app, after) { result["keyboardWithoutFocus"] = true }
        let t3 = Date()
        result.merge(evidence(before, after, a)) { _, new in new }
        if Driver.cover(in: before) == nil, let cover = Driver.cover(in: after) {
            let (what, line) = coverLine(cover, in: after)
            result["cameUp"] = ["kind": what, "line": line]
        }
        result["timing"] = ["readBeforeMs": ms(t0, t1), "actMs": ms(t1, t2), "settleAndCheckMs": ms(t2, t3)]
        return result
    }

    /// Whether the action left a keyboard on screen that no element has the focus of: its keys
    /// then do nothing (the iOS 27.1 Duo simulator after `app.typeText("\n")`, 2026-11-29). Asked
    /// only when the read shows one, and again after half a second (without a new read, so refs
    /// and generations stay the read's), so a keyboard still going away isn't counted. XCUITest's
    /// `hasKeyboardFocus` decides: the snapshot's `focused` is the focus engine's, which no text
    /// field with the keyboard up set in the phone's reads of 2026-11-29.
    private func keyboardWithoutFocus(_ app: XCUIApplication, _ after: Screen) -> Bool {
        func noFocus() -> Bool { !app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == YES")).firstMatch.exists }
        guard after.elements.contains(where: { $0.type == .keyboard && $0.visible }), noFocus() else { return false }
        _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.5))
        // Still on screen, not only in the tree: a dismissed keyboard can stay there off screen.
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return false }
        let frame = keyboard.frame
        return frame.width >= 1 && frame.height >= 1 && !frame.intersection(after.window).isEmpty && noFocus()
    }

    /// Reads until two reads in a row agree (or 2 s pass).
    private func settle(_ id: String, _ app: XCUIApplication, enabled: Bool) throws -> Screen {
        var current = try read(id, app)
        guard enabled else { return current }
        let deadline = Date(timeIntervalSinceNow: 2)
        while Date() < deadline {
            let next = try read(id, app)
            if next.signature == current.signature { return next }
            current = next
        }
        return current
    }

    private func evidence(_ before: Screen, _ after: Screen, _ a: Args) -> [String: Any] {
        let diff = Render.diff(before, after, frames: a.bool("frames") ?? true)
        var mode = a.string("evidence") ?? "auto"
        if mode == "auto" {
            let churn = diff.added + diff.removed
            mode = churn > max(8, Int(Double(after.shownVisible.count) * 0.6)) ? "snapshot" : "diff"
        }
        var out: [String: Any] = [
            "generation": after.generation,
            "changed": !diff.isEmpty,
            "evidence": mode,
            "counts": ["added": diff.added, "removed": diff.removed, "changed": diff.changed, "moved": diff.moved],
        ]
        if mode == "diff" || mode == "both" { out["diff"] = diff.text }
        if mode == "snapshot" || mode == "both" { out["snapshot"] = render(after, a) }
        return out
    }

    private struct Resolved {
        var point: CGPoint?
        var element: XCUIElement?
        var info: [String: Any]
        /// The snapshot's element a ref or selector named (nil for a bare point).
        var found: Element?
    }

    private func resolve(_ target: Target, in screen: Screen, app: XCUIApplication) throws -> Resolved {
        switch target {
        case .point(let point):
            guard screen.window.contains(point) else {
                throw RunnerError(400, "out-of-bounds", "(\(Int(point.x)),\(Int(point.y))) is outside the app's window \(Render.rect(screen.window)).")
            }
            return Resolved(point: point, element: nil, info: ["point": [point.x, point.y], "via": "coordinate"])
        case .ref(let ref, let generation):
            guard let element = screen.elements.first(where: { $0.ref == ref }) else {
                let was = refs.summary(ref: ref, generation: generation).map { " (it was \($0.summary.line) in s\($0.generation))" } ?? ""
                throw RunnerError(409, "stale-ref", "@e\(ref) is no longer on screen\(was). The screen is now s\(screen.generation).",
                                  extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
            }
            if let generation, generation != screen.generation {
                guard let then = refs.summary(ref: ref, generation: generation) else {
                    throw RunnerError(409, "stale-ref", "s\(generation) is too old to check @e\(ref) against. The screen is now s\(screen.generation).",
                                      extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
                }
                if Render.rect(then.summary.frame) != Render.rect(element.frame) || then.summary.key != element.key {
                    throw RunnerError(409, "stale-ref", "@e\(ref) moved or changed since s\(generation): it was \(then.summary.line), now \(Render.named(element, frames: true)).",
                                      extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
                }
            }
            return try locate(element, in: screen, app: app)
        case .selector(let selector):
            return try locate(try find(selector, in: screen), in: screen, app: app)
        }
    }

    /// What a selector matches in the snapshot, in its order. A control and the text inside it
    /// often share a label: only the outermost match counts. `index` is a position in this list,
    /// for a tap and a wait alike.
    private func outermostMatches(_ selector: Selector, in screen: Screen) -> [Element] {
        let matches = screen.elements.filter { $0.type != .application && selector.matches($0) }
        let indices = Set(matches.map(\.index))
        return matches.filter { match in
            var parent = match.parent
            while let p = parent {
                if indices.contains(p) { return false }
                parent = screen.elements[p].parent
            }
            return true
        }
    }

    private func find(_ selector: Selector, in screen: Screen) throws -> Element {
        let matches = outermostMatches(selector, in: screen)
        let snapshot = Render.screen(screen, full: false, frames: true, maxLines: 400)
        if let index = selector.index {
            // Across the share sheet's process a position doesn't tell an app from a person of the same name (review S5).
            if ShareSheetRules.indexRefused(fromProcess: matches.map(\.fromProcess)) {
                let refsList = matches.prefix(8).map { "@e\($0.ref)" }.joined(separator: " ")
                throw RunnerError(409, "ambiguous", "\(selector.description) with an index: \(matches.count) match (\(refsList)), and some are in the share sheet, "
                    + "read through its own process, where a position doesn't tell an app from a person of the same name. Pass a ref after reading the snapshot.",
                    extra: ["snapshot": snapshot])
            }
            guard index >= 0, index < matches.count else {
                throw RunnerError(404, "not-found", "\(selector.description): only \(matches.count) match.", extra: ["snapshot": snapshot])
            }
            return matches[index]
        }
        if matches.isEmpty {
            // A share sheet over the app that couldn't be read: say so, since what was asked for may be in it.
            let unread = screen.shareSheet.flatMap { $0.source == "none" ? " The share sheet over the app wasn't read (\($0.note ?? "its own process gave nothing")), so nothing in it can be found." : nil } ?? ""
            throw RunnerError(404, "not-found", "Nothing matches \(selector.description).\(unread)", extra: ["snapshot": snapshot])
        }
        if matches.count > 1 {
            // The one visible match, unless any match was read through the share sheet's own process
            // (then what is visible doesn't tell an app from a person of the same name).
            if let pick = ShareSheetRules.tieBreak(visible: matches.map(\.visible), fromProcess: matches.map(\.fromProcess)) { return matches[pick] }
            let refsList = matches.prefix(8).map { "@e\($0.ref)" }.joined(separator: " ")
            let across = matches.contains(where: \.fromProcess)
                ? " Some are in the share sheet, read through its own process, so none is picked by what is visible or by an index. Pass a ref after reading the snapshot."
                : " Pass index or a ref."
            throw RunnerError(409, "ambiguous", "\(matches.count) elements match \(selector.description): \(refsList).\(across)", extra: ["snapshot": snapshot])
        }
        return matches[0]
    }

    /// On screen: aim at the middle of its visible part. Off screen: let XCUITest find it and
    /// scroll it into view.
    private func locate(_ element: Element, in screen: Screen, app: XCUIApplication) throws -> Resolved {
        var info: [String: Any] = ["target": Render.named(element, frames: true), "ref": "@e\(element.ref)"]
        // Read through the share sheet's process, whose contents lie outside the sheet: its frames can't be trusted (review M3).
        try requireNotMisplaced(element, in: screen)
        if let cover = element.coveredBy {
            throw RunnerError(409, "covered", "\(Render.named(element, frames: true)) is covered by the \(cover)."
                + (cover == "keyboard" ? " Dismiss it first (press return) or scroll." : ""),
                extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
        }
        // Read through the share sheet's own process: touched only where it is drawn. An XCUITest
        // query would look for it in the app under test, not in the sheet's process.
        if ShareSheetRules.offScreenRefused(fromProcess: element.fromProcess, visible: element.visible, viaElement: via == "element") {
            throw RunnerError(409, "off-screen", "\(Render.named(element, frames: true)) is in the share sheet, read through its own process, and "
                + (element.visible ? "via element can't reach it there" : "isn't on screen") + "; it is touched only where it is drawn, by its point. "
                + "Scroll the sheet's row to bring it into view first.",
                extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
        }
        if element.visible, via != "element" {
            // The middle of its visible part must not be under something drawn later (an alert, say).
            let point = element.hitPoint
            if let cover = screen.elements[(element.index + 1)...].first(where: {
                Reader.occludes($0) && $0.visible && $0.visibleFrame.contains(point) && !Reader.isAncestor(element.index, of: $0.index, in: screen.elements)
            }) {
                throw RunnerError(409, "covered", "\(Render.named(element, frames: true)) is under \(Render.named(cover, frames: true)).",
                                  extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
            }
            info["via"] = "coordinate"
            info["point"] = [point.x.rounded(), point.y.rounded()]
            return Resolved(point: point, element: nil, info: info, found: element)
        }
        // Off screen: XCUITest finds it by its identifier, or its label, only when no other element
        // of its type shares that in the snapshot; never by counting positions among look-alikes.
        let same = screen.elements.filter { $0.type == element.type && $0.index != element.index
            && (!element.identifier.isEmpty ? $0.identifier == element.identifier : $0.label == element.label) }
        guard same.isEmpty, !(element.identifier.isEmpty && element.label.isEmpty) else {
            throw RunnerError(409, "off-screen", "\(Render.named(element, frames: true)) is off screen and has look-alikes; scroll it into view first (scroll --until).",
                              extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
        }
        info["via"] = "element"
        var query = app.descendants(matching: element.type)
        query = !element.identifier.isEmpty
            ? query.matching(NSPredicate(format: "identifier == %@", element.identifier))
            : query.matching(NSPredicate(format: "label == %@", element.label))
        return Resolved(point: nil, element: query.firstMatch, info: info, found: element)
    }

    /// Refuses an element read through the share sheet's process when what that process shows lies
    /// outside the sheet (`ShareSheetRead.misplaced`): a touch at its frame could land on another
    /// cell, a person's included (review M3).
    private func requireNotMisplaced(_ element: Element, in screen: Screen) throws {
        guard element.fromProcess, let sheet = screen.shareSheet, sheet.misplaced else { return }
        throw RunnerError(409, "wrong-element", ShareSheetRules.misplacedRefusal(Render.named(element, frames: true), sheet: sheet.frame),
                          extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
    }

    /// For a touch aimed at a ref or selector: resolves it, then reads again until the element
    /// holds still (its frame the same in two reads in a row, up to 2 s; an element still moving
    /// is refused) and checks that the point reaches it (`hitProblem`). On a phone a tap by ref
    /// in the share sheet's app row once landed on the people row above it (2026-11-28). A bare
    /// point, or an off-screen element XCUITest scrolls to and taps itself, is passed through.
    private func steadyTarget(_ target: Target, id: String, app: XCUIApplication, before: Screen) throws -> (Resolved, Screen) {
        var screen = before
        var resolved = try resolve(target, in: screen, app: app)
        if case .point = target { return (resolved, screen) }
        guard resolved.point != nil, var element = resolved.found else { return (resolved, screen) }
        let started = Date()
        while true {
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.15))
            let next = try read(id, app)
            let again = try resolve(target, in: next, app: app)
            screen = next
            resolved = again
            guard again.point != nil, let now = again.found else { return (again, next) }
            if Render.rect(now.frame) == Render.rect(element.frame), Render.rect(now.visibleFrame) == Render.rect(element.visibleFrame) {
                element = now
                break
            }
            if Date().timeIntervalSince(started) > 2 {
                throw RunnerError(409, "moving", "\(Render.named(now, frames: true)) is still moving 2 s later (it was at \(Render.rect(element.frame))); nothing was touched. "
                    + "Wait for the screen to settle, then try again.",
                    extra: ["snapshot": Render.screen(next, full: false, frames: true, maxLines: 400)])
            }
            element = now
        }
        if let point = resolved.point, let problem = Driver.hitProblem(element, at: point, in: screen) {
            throw RunnerError(409, "wrong-element", problem, extra: ["snapshot": Render.screen(screen, full: false, frames: true, maxLines: 400)])
        }
        let moved = Date().timeIntervalSince(started) > 0.5
        if moved { resolved.info["waitedForStillMs"] = milliseconds(since: started) }
        return (resolved, screen)
    }

    /// Ancestors whose frame a touch on one of their elements must fall inside: the window, and
    /// what is laid over the app (a popover, sheet, alert or dialog, or a view drawn by another
    /// process). A point outside one means the element's frame is not where it is drawn.
    static func holdsTouches(_ e: Element) -> Bool {
        [.window, .popover, .sheet, .alert, .dialog].contains(e.type) || e.identifier.hasSuffix("RemoteContainerView")
    }

    /// What takes a touch where it lands: controls, not the containers and bars around them
    /// (a table's frame reaches under its navigation bar, which is still drawn over it).
    static let touchable: Set<XCUIElement.ElementType> = Set(ShareSheetRules.touchable.compactMap(ElementTypes.parse))

    /// Containers and bars, never named as "what is there".
    static let containers: Set<XCUIElement.ElementType> = [
        .application, .window, .scrollView, .table, .collectionView, .webView, .navigationBar, .tabBar,
        .toolbar, .popover, .sheet, .alert, .dialog, .keyboard,
    ]

    /// Why a touch at `point` would not reach `target`, or nil when it would: the point must lie
    /// inside every ancestor that holds touches, and the topmost control there (the last one in
    /// the read whose visible part covers the point) must be the target, a part of it, or one
    /// that holds it. Says what is there instead.
    static func hitProblem(_ target: Element, at point: CGPoint, in screen: Screen) -> String? {
        let elements = screen.elements
        let related = { (e: Element) in
            e.index == target.index || Reader.isAncestor(target.index, of: e.index, in: elements) || Reader.isAncestor(e.index, of: target.index, in: elements)
        }
        let at = "(\(Int(point.x.rounded())),\(Int(point.y.rounded())))"
        let top = elements.last { touchable.contains($0.type) && $0.visible && $0.visibleFrame.contains(point) }
        // What is there, named without anything read through the share sheet's process (review M2):
        // this refusal guards a tap that would land on a person's cell.
        let instead = { (other: Element?) -> String in
            guard let other, !related(other) else { return "nothing the snapshot names is there (the app's background, or a view without a label)" }
            return "what is there is \(Render.named(other, frames: true))"
        }
        // A point inside the share sheet reaches the sheet, whatever the target: it must be in it
        // (an element of the app behind it, or the container itself, would get a touch that lands
        // on whatever the sheet shows there, unknown when the sheet is unread).
        if let sheet = screen.shareSheet,
           ShareSheetRules.outsideSheet(point: point, sheet: sheet.frame, targetInSheet: ShareSheetRules.inSheet(
               target: target.index, container: sheet.container, parent: elements.map(\.parent),
               wraps: elements.map { [.popover, .sheet, .alert, .dialog].contains($0.type) }, frames: elements.map(\.frame))) {
            let container = elements[sheet.container]
            return "Not touched: \(at), the middle of \(Render.named(target, frames: true)), is inside the share sheet \(Render.named(container, frames: true)), "
                + "but \(target.index == sheet.container ? "that is the sheet's container itself, not something in it" : "it isn't part of the sheet")"
                + (sheet.source == "none" ? "; the sheet's contents weren't read, so what is there isn't known." : "; what is there is the sheet's.")
        }
        var parent = target.parent
        while let i = parent {
            let holder = elements[i]
            if holdsTouches(holder), holder.frame.width >= 1, holder.frame.height >= 1, !holder.frame.insetBy(dx: -0.5, dy: -0.5).contains(point) {
                let outside = elements.last { $0.shown && $0.visible && !containers.contains($0.type) && $0.visibleFrame.contains(point) && !related($0) }
                return "Not touched: \(at), the middle of \(Render.named(target, frames: true)), is outside \(Render.named(holder, frames: true)), which holds it, "
                    + "so its frame is not where it is drawn; \(instead(outside))."
            }
            parent = holder.parent
        }
        if let top, !related(top) {
            return "Not touched: at \(at), the middle of \(Render.named(target, frames: true)), \(instead(top)), on top of it."
        }
        return nil
    }

    /// How a point becomes a touch: "window" (offset from the app's first window; the default),
    /// "app" (offset from the application element), or "element" (an XCUITest query taps the element
    /// itself). On the unfolded iPhone Duo simulator, "app" touches miss: the application element's
    /// frame is in the inner panel's native (portrait) space, and its touches go to the other panel.
    private var via = "window"

    private func coordinate(_ app: XCUIApplication, _ point: CGPoint, _ screen: Screen) -> XCUICoordinate {
        if via == "window" {
            let window = app.windows.firstMatch
            let frame = window.frame
            return window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: point.x - frame.minX, dy: point.y - frame.minY))
        }
        return app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: point.x - screen.window.minX, dy: point.y - screen.window.minY))
    }

    private func gesture(
        _ a: Args, kind: String,
        _ atPoint: (XCUICoordinate) -> Void,
        element atElement: (XCUIElement) -> Void
    ) throws -> [String: Any] {
        guard let target = try Target.parse(a) else {
            throw RunnerError.badRequest("\(kind) needs a ref, a selector (id, label, labelPattern, type) or x and y.")
        }
        return try perform(a, kind: kind) { id, app, first in
            let (resolved, before) = try steadyTarget(target, id: id, app: app, before: first)
            var info = resolved.info
            if let found = resolved.found { info["route"] = found.fromProcess ? "share-sheet-process" : "elements" }
            if let point = resolved.point {
                let c = coordinate(app, point, before)
                info["screenPoint"] = [c.screenPoint.x.rounded(), c.screenPoint.y.rounded()]
                atPoint(c)
            } else if let element = resolved.element {
                atElement(element)
            }
            return info
        }
    }

    private func drag(_ app: XCUIApplication, _ screen: Screen, from: CGPoint, to: CGPoint, duration: Double, hold: Double) {
        let start = coordinate(app, from, screen)
        let end = coordinate(app, to, screen)
        let distance = hypot(to.x - from.x, to.y - from.y)
        let velocity = max(distance / max(duration, 0.05), 100)
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: XCUIGestureVelocity(velocity), thenHoldForDuration: hold)
    }

    /// Where a swipe or scroll happens: the target's visible frame, else the largest scrolling
    /// area on screen, else the window; inset so it never starts on a system edge.
    private func area(_ a: Args, _ screen: Screen) throws -> CGRect {
        var rect = screen.window
        var element: Element?
        switch try Target.parse(a) {
        case .ref(let ref, _)?:
            guard let found = screen.elements.first(where: { $0.ref == ref }) else {
                throw RunnerError(409, "stale-ref", "@e\(ref) is no longer on screen.")
            }
            element = found
        case .selector(let selector)?:
            element = try find(selector, in: screen)
        case .point?, nil:
            element = screen.elements
                .filter { Reader.clipsChildren($0.type) && $0.visible }
                .max { $0.visibleFrame.width * $0.visibleFrame.height < $1.visibleFrame.width * $1.visibleFrame.height }
        }
        if let element {
            try requireNotMisplaced(element, in: screen)
            guard element.visible else { throw RunnerError(409, "not-visible", "\(Render.named(element, frames: true)) is off screen.") }
            rect = element.visibleFrame
        }
        return rect.insetBy(dx: rect.width * 0.1, dy: rect.height * 0.12)
    }

    /// "up" means the finger moves up.
    private func swipePoints(_ direction: String, in rect: CGRect, distance: Double) throws -> (CGPoint, CGPoint) {
        let centre = CGPoint(x: rect.midX, y: rect.midY)
        let dx = rect.width * distance / 2
        let dy = rect.height * distance / 2
        switch direction {
        case "up": return (CGPoint(x: centre.x, y: centre.y + dy), CGPoint(x: centre.x, y: centre.y - dy))
        case "down": return (CGPoint(x: centre.x, y: centre.y - dy), CGPoint(x: centre.x, y: centre.y + dy))
        case "left": return (CGPoint(x: centre.x + dx, y: centre.y), CGPoint(x: centre.x - dx, y: centre.y))
        case "right": return (CGPoint(x: centre.x - dx, y: centre.y), CGPoint(x: centre.x + dx, y: centre.y))
        default: throw RunnerError.badRequest("direction must be up, down, left or right.")
        }
    }

    private func swipe(_ a: Args) throws -> [String: Any] {
        try perform(a, kind: "swipe") { _, app, before in
            let from: CGPoint
            let to: CGPoint
            if let f = a.point("from"), let t = a.point("to") {
                (from, to) = (f, t)
            } else {
                let direction = try a.requireString("direction")
                let distance = min(max(a.double("distance") ?? 0.6, 0.1), 1)
                (from, to) = try swipePoints(direction, in: try area(a, before), distance: distance)
            }
            for point in [from, to] where !before.window.contains(point) {
                throw RunnerError(400, "out-of-bounds", "(\(Int(point.x)),\(Int(point.y))) is outside the app's window \(Render.rect(before.window)).")
            }
            try requireAwayFromEdges(from, in: before)
            drag(app, before, from: from, to: to, duration: min(max(a.double("duration") ?? 0.3, 0.05), 5), hold: 0)
            return ["from": [from.x.rounded(), from.y.rounded()], "to": [to.x.rounded(), to.y.rounded()]]
        }
    }

    /// Scrolls content: "down" shows what's further down (the finger moves up). With `until`, keeps
    /// going (up to `max` drags) until that element is on screen, and stops at the end of the content.
    private func scroll(_ a: Args) throws -> [String: Any] {
        let direction = try a.requireString("direction")
        let finger = ["down": "up", "up": "down", "right": "left", "left": "right"][direction]
        guard let finger else { throw RunnerError.badRequest("direction must be up, down, left or right.") }
        let until = try a.object("until").flatMap { try Selector.parse($0) }
        let limit = min(max(a.int("max") ?? 10, 1), 50)
        return try perform(a, kind: "scroll") { id, app, before in
            var current = before
            var drags = 0
            var found = until.flatMap { u in current.elements.first { u.matches($0) && $0.visible } }
            var reachedEnd = false
            while found == nil, drags < (until == nil ? 1 : limit) {
                let (from, to) = try swipePoints(finger, in: try area(a, current), distance: min(max(a.double("distance") ?? 0.6, 0.1), 1))
                try requireAwayFromEdges(from, in: current)
                drag(app, current, from: from, to: to, duration: 0.4, hold: 0.15)
                drags += 1
                let next = try read(id, app)
                if let until { found = next.elements.first { until.matches($0) && $0.visible } }
                if next.signature == current.signature {
                    reachedEnd = true
                    current = next
                    break
                }
                current = next
            }
            var info: [String: Any] = ["direction": direction, "drags": drags, "reachedEnd": reachedEnd]
            if let until {
                guard let found else {
                    throw RunnerError(404, "not-found", "Scrolled \(direction) \(drags) times\(reachedEnd ? " to the end" : ""); \(until.description) is not on screen.",
                                      extra: ["snapshot": Render.screen(current, full: false, frames: true, maxLines: 400)])
                }
                info["found"] = Render.named(found, frames: true)
            }
            return info
        }
    }

    private func type(_ a: Args) throws -> [String: Any] {
        guard let text = a.string("text") else { throw RunnerError.badRequest("text is required.") }
        let target = try Target.parse(a)
        let replace = a.bool("replace") ?? false
        return try perform(a, kind: "type") { id, app, before in
            var info: [String: Any] = ["characters": text.count]
            // Whether it went into a secure field: the host then keeps only the length.
            let focusedBefore = before.elements.first(where: \.focused)
            if let target {
                let resolved = try steadyTarget(target, id: id, app: app, before: before).0
                info.merge(resolved.info) { _, new in new }
                if let point = resolved.point {
                    // Replacing: tap near the right end so the cursor lands after the existing text.
                    var aim = point
                    if replace, let ref = resolved.info["ref"] as? String,
                       let element = before.elements.first(where: { "@e\($0.ref)" == ref }) {
                        aim = CGPoint(x: max(element.visibleFrame.maxX - 8, element.visibleFrame.minX + 1), y: point.y)
                    }
                    coordinate(app, aim, before).tap()
                } else if let element = resolved.element {
                    element.tap()
                }
            }
            if replace {
                // The field's text as read before the tap; with no target, the focused field's.
                let field = (info["ref"] as? String).flatMap { ref in before.elements.first { "@e\($0.ref)" == ref } }
                    ?? before.elements.first(where: \.focused)
                guard let field else {
                    throw RunnerError(409, "no-focus", "replace needs a target field (ref or selector).")
                }
                let existing = field.value == field.placeholder ? "" : field.value
                if !existing.isEmpty {
                    app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count))
                }
                info["cleared"] = existing.count
            }
            let field = (info["ref"] as? String).flatMap { ref in before.elements.first { "@e\($0.ref)" == ref } } ?? focusedBefore
            let secure = field.map { $0.type == .secureTextField } ?? (app.secureTextFields.matching(NSPredicate(format: "hasKeyboardFocus == YES")).firstMatch.exists)
            info["secure"] = secure
            // What the field should read afterwards: the text alone after a replace, else what it held plus the text.
            let held = field.map(Driver.fieldText) ?? ""
            if !text.isEmpty { app.typeText(text) }
            if let field {
                info["readBack"] = try readBack(field, wanted: replace ? text : held + text, held: held, typed: text, replace: replace, secure: secure, id: id, app: app)
            } else {
                info["readBack"] = ["status": "no-field"]
            }
            if a.bool("submit") == true { info["returnInto"] = Driver.typeReturn(app) }
            return info
        }
    }

    /// Return, sent to the element that has the keyboard's focus when one does, else to the app.
    /// On the iOS 27.1 Duo simulator `app.typeText("\n")` took the field's focus away and left
    /// the keyboard drawn with no field (its keys did nothing;
    /// 2026-11-29), where the element's own `typeText("\n")` didn't.
    static func typeReturn(_ app: XCUIApplication) -> String {
        let focused = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == YES")).firstMatch
        if focused.exists {
            focused.typeText("\n")
            return "focused element"
        }
        app.typeText("\n")
        return "app"
    }

    /// A field's text, with a placeholder counted as empty.
    static func fieldText(_ e: Element) -> String {
        e.value == e.placeholder ? "" : e.value
    }

    /// Reads the field back (for up to 5 s: a slow keyboard can still be taking the last characters
    /// when typeText returns, as seen on a first session) and says how it compares with
    /// what it should read, in lengths only: what was typed never leaves the runner. A secure field
    /// shows a dot per character, so only its length is compared.
    ///   exact: it reads what it should; short: it holds fewer characters (keys were lost);
    ///   old-text: after a replace, old text is still there; different: the same length or longer
    ///   but different (smart punctuation, autocorrect, a formatter); unreadable: it isn't on
    ///   screen to read (a sheet came up over it, say).
    private func readBack(_ field: Element, wanted: String, held: String, typed: String, replace: Bool, secure: Bool,
                          id: String, app: XCUIApplication) throws -> [String: Any] {
        let deadline = Date(timeIntervalSinceNow: 5)
        var value: String?
        repeat {
            let screen = try read(id, app)
            value = screen.elements.first { $0.ref == field.ref }.map(Driver.fieldText)
            if let value, secure ? value.count == wanted.count : value == wanted { break }
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.2))
        } while Date() < deadline
        var out: [String: Any] = ["wanted": wanted.count, "secure": secure]
        guard let value else {
            out["status"] = "unreadable"
            return out
        }
        out["read"] = value.count
        let oldText = replace && !held.isEmpty && value.count > typed.count
            && (secure || value.hasSuffix(typed) || value.hasPrefix(held) || value == held)
        if secure ? value.count == wanted.count : value == wanted {
            out["status"] = "exact"
        } else if value.count < wanted.count {
            out["status"] = "short"
        } else if oldText {
            out["status"] = "old-text"
        } else {
            out["status"] = "different"
        }
        return out
    }

    private func press(_ a: Args) throws -> [String: Any] {
        let key = try a.requireString("key")
        let keys: [String: String] = [
            "return": "\n", "enter": "\n", "tab": "\t", "space": " ",
            "delete": XCUIKeyboardKey.delete.rawValue, "backspace": XCUIKeyboardKey.delete.rawValue,
            "escape": XCUIKeyboardKey.escape.rawValue,
        ]
        if key == "back" {
            // Only a control that is positively the navigation Back (identifier BackButton, which
            // UIKit and SwiftUI give the bar's back button and which the system's Back beside the
            // folded Duo's app is looked for by): in the app's navigation bar, then anywhere in the
            // app, then in SpringBoard's tree outside the status bar (whose return-to-app control
            // switches apps). Never a Cancel or Close, never a blind tap or an edge swipe.
            return try perform(a, kind: "press") { _, app, before in
                var searched: [String] = ["the app's navigation bar (a button identified BackButton)"]
                if let button = before.elements.first(where: { e in
                    e.type == .button && e.visible && e.identifier == "BackButton"
                        && !(e.fromProcess && before.shareSheet?.misplaced == true)
                        && before.elements.contains { $0.type == .navigationBar && Reader.isAncestor($0.index, of: e.index, in: before.elements) }
                }) {
                    coordinate(app, button.hitPoint, before).tap()
                    return ["key": key, "via": "navigation bar back button", "target": Render.named(button, frames: true)]
                }
                let backs = NSPredicate(format: "identifier == 'BackButton'")
                searched.append("buttons identified BackButton anywhere in the app")
                if let button = app.buttons.matching(backs).allElementsBoundByIndex.first(where: { $0.exists && $0.isHittable }) {
                    let line = "[button] \"\(button.label)\" #BackButton"
                    button.tap()
                    return ["key": key, "via": "the app's Back button", "target": line]
                }
                searched.append("the same in the system's own interface beside the app, outside the status bar")
                let systemBack = outside("the search for the system's Back control") { () -> XCUIElement? in
                    let statusBars = springboard.statusBars.allElementsBoundByIndex.map(\.frame)
                    return springboard.buttons.matching(backs).allElementsBoundByIndex.first(where: { b in
                        b.exists && b.isHittable && !statusBars.contains { $0.intersects(b.frame) } && !b.identifier.lowercased().contains("breadcrumb")
                    })
                }
                if let button = systemBack {
                    outside("the tap on the system's Back control") { button.tap() }
                    return ["key": key, "via": "the system's Back button", "target": "[button] \"Back\" #BackButton (system)"]
                }
                throw RunnerError(404, "no-back-control", "no back control found (searched \(searched.joined(separator: "; ")))")
            }
        }
        if let sequence = keys[key] {
            return try perform(a, kind: "press") { _, app, _ in
                if sequence == "\n" { return ["key": key, "into": Driver.typeReturn(app)] }
                app.typeText(sequence)
                return ["key": key]
            }
        }
        switch key {
        case "home":
            let (id, app) = try targetApp(a)
            XCUIDevice.shared.press(.home)
            let deadline = Date(timeIntervalSinceNow: 3)
            var state = app.state
            while state == .runningForeground, Date() < deadline {
                _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
                state = app.state
            }
            guard state != .runningForeground else {
                throw RunnerError(500, "no-effect", "home had no effect on this device (\(id) is still in front 3 s later)")
            }
            return ["action": ["kind": "press", "key": key], "bundleId": id, "state": stateName(state), "changed": true, "evidence": "state"]
        case "volume-up", "volume-down":
            #if targetEnvironment(simulator)
            throw RunnerError(400, "unsupported", "The Simulator has no volume buttons.")
            #else
            XCUIDevice.shared.press(key == "volume-up" ? .volumeUp : .volumeDown)
            return ["action": ["kind": "press", "key": key], "changed": false, "evidence": "none"]
            #endif
        default:
            throw RunnerError.badRequest("key must be back, home, return, tab, space, delete, escape, volume-up or volume-down.")
        }
    }

    // MARK: - Waiting

    /// `{target (ref or selector), state: exists|gone|visible|label|value|enabled|disabled, pattern, timeout}`
    private func wait(_ a: Args) throws -> [String: Any] {
        let (id, app) = try targetApp(a)
        try requireFrontmost(id, app)
        let before = lastScreen?.bundleId == id ? lastScreen : nil
        var result = try evaluate(a, id: id, app: app, defaultTimeout: 5)
        let after = try read(id, app)
        if let before {
            result.merge(evidence(before, after, a)) { old, _ in old }
        } else {
            result["generation"] = after.generation
            result["snapshot"] = render(after, a)
        }
        return result
    }

    private enum Found {
        case one(Element?)
        case many([Element])
    }

    /// Waits for a condition by reading the screen again and again (never an XCUITest query that
    /// could find a look-alike), so a ref and an index mean the same here as for a tap: the
    /// element as the snapshot lists it.
    private func evaluate(_ a: Args, id: String, app: XCUIApplication, defaultTimeout: Double) throws -> [String: Any] {
        let state = a.string("state") ?? "exists"
        let timeout = min(max(a.double("timeout") ?? defaultTimeout, 0), 120)
        guard ["exists", "gone", "visible", "label", "value", "enabled", "disabled"].contains(state) else {
            throw RunnerError.badRequest("state must be exists, gone, visible, label, value, enabled or disabled.")
        }
        guard let target = try Target.parse(a) else {
            throw RunnerError.badRequest("wait needs a ref or a selector (id, label, labelPattern, type).")
        }
        let described: String
        // For a gone wait on an old ref: which rule decided, with the counts.
        var rule: String?
        let lookup: (Screen) -> Found
        switch target {
        case .ref(let ref, _):
            if let screen = lastScreen, screen.bundleId == id, let found = screen.elements.first(where: { $0.ref == ref }) {
                described = Render.named(found, frames: false)
                lookup = { screen in .one(screen.elements.first { $0.ref == ref }) }
            } else if state == "gone", let known = refs.summary(ref: ref) {
                // A ref no longer in the latest read (or given out while another app was read),
                // decided on fresh reads of this app by its identity (its key), never its place:
                // unique when it was read or in the fresh read, gone means nothing with that key on
                // screen; look-alikes (several with one key, then and now), gone means fewer of
                // them than in the read that gave the ref.
                described = known.summary.line
                let key = known.summary.key
                let then = refs.count(key: key, generation: known.generation)
                lookup = { screen in
                    let like = screen.elements.filter { $0.key == key }
                    if like.isEmpty {
                        rule = "nothing like it on screen"
                        return .one(nil)
                    }
                    if then > 1, like.count > 1 {
                        rule = "\(like.count) like it, was \(then)"
                        return .one(like.count < then ? nil : like[0])
                    }
                    rule = then > 1 ? "\(like.count) like it, was \(then): one left counts as it" : "still on screen, wherever it is"
                    return .one(like[0])
                }
            } else {
                throw RunnerError(409, "stale-ref", "@e\(ref) isn't in the latest snapshot; take a snapshot first.")
            }
        case .selector(let selector):
            described = selector.description
            lookup = { [unowned self] screen in
                let matches = self.outermostMatches(selector, in: screen)
                if let index = selector.index { return .one(index >= 0 && index < matches.count ? matches[index] : nil) }
                return .many(matches)
            }
        case .point:
            throw RunnerError.badRequest("wait needs an element, not a point.")
        }
        var pattern: NSRegularExpression?
        if state == "label" || state == "value" {
            let source = try a.requireString("pattern")
            do { pattern = try NSRegularExpression(pattern: source) } catch {
                throw RunnerError.badRequest("pattern is not a valid regular expression: \(source)")
            }
        }
        let started = Date()
        let deadline = Date(timeIntervalSinceNow: timeout)
        var met = false
        var last = ""
        repeat {
            let screen = try read(id, app)
            let found = lookup(screen)
            switch state {
            case "exists":
                if case .one(let e) = found { met = e != nil } else if case .many(let all) = found { met = !all.isEmpty }
            case "gone":
                if case .one(let e) = found { met = e == nil } else if case .many(let all) = found { met = all.isEmpty }
            default:
                var element: Element?
                switch found {
                case .one(let e): element = e
                case .many(let all):
                    let visible = all.filter(\.visible)
                    if all.count == 1 { element = all[0] } else if visible.count == 1 { element = visible[0] } else if all.count > 1 {
                        throw RunnerError(409, "ambiguous", "\(all.count) elements match \(described). Pass index or a ref.")
                    }
                }
                guard let element else { break }
                switch state {
                case "visible": met = element.visible
                case "enabled": met = element.enabled
                case "disabled": met = !element.enabled
                default:
                    let read = state == "label" ? element.label : element.value
                    met = pattern.map { $0.firstMatch(in: read, range: NSRange(read.startIndex..., in: read)) != nil } ?? false
                    // What was read is returned, except from the share sheet's process (review M2).
                    last = element.fromProcess ? "" : read
                }
            }
            if met || Date() >= deadline { break }
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
        } while app.state == .runningForeground
        var out: [String: Any] = [
            "condition": "\(described) \(state)" + (a.string("pattern").map { " ~/\($0)/" } ?? ""),
            "status": met ? "met" : "timeout",
            "waitedMs": milliseconds(since: started),
        ]
        if !last.isEmpty { out["last"] = last }
        if let rule { out["rule"] = rule }
        return out
    }

    // MARK: - Alerts

    private func alert(_ a: Args) throws -> [String: Any] {
        let (id, app) = try targetApp(a)
        try requireFrontmost(id, app)
        let includeSystem = a.bool("system") ?? false
        var found: [(source: String, element: XCUIElement)] = []
        let appAlerts = app.alerts
        for i in 0..<appAlerts.count { found.append(("app", appAlerts.element(boundBy: i))) }
        // Sheets in the app's own tree, the system's among them ("Save Password?", say).
        let appSheets = app.sheets
        for i in 0..<appSheets.count { found.append(("app", appSheets.element(boundBy: i))) }
        var systemHidden = false
        if includeSystem {
            outside("reading the system alerts") {
                let system = springboard.alerts
                // A system alert sits on top of the app's own.
                for i in 0..<system.count { found.insert(("system", system.element(boundBy: i)), at: 0) }
            }
        } else {
            systemHidden = outside("the check for a system alert") { springboard.alerts.firstMatch.exists }
        }
        let describeOne = { (entry: (source: String, element: XCUIElement)) throws -> [String: Any] in
            try self.onAlert(entry.source, "reading the system alert") { try self.describe(alert: entry.element, source: entry.source) }
        }
        let action = a.string("action") ?? "list"
        if action == "list" {
            var result: [String: Any] = ["alerts": try found.map { try describeOne($0) }]
            if systemHidden { result["note"] = "A system alert is showing; pass system: true to read it." }
            return result
        }
        guard action == "tap" else { throw RunnerError.badRequest("action must be list or tap.") }
        let label = try a.requireString("button")
        let predicate = NSPredicate(format: "label == %@", label)
        guard let match = found.first(where: { entry in
            onAlert(entry.source, "reading the system alert") { entry.element.buttons.matching(predicate).firstMatch.exists }
        }) else {
            let buttons = try found.flatMap { try describeOne($0)["buttons"] as? [String] ?? [] }
            throw RunnerError(404, "not-found", "No alert has a button \"\(label)\"" + (buttons.isEmpty ? "; no alert is showing." : ". Buttons: \(buttons.joined(separator: ", ")).")
                              + (systemHidden ? " A system alert is showing; pass system: true." : ""))
        }
        let description = try describeOne(match)
        let title = description["title"] as? String ?? ""
        let buttons = description["buttons"] as? [String] ?? []
        if guardsMoney, let guarded = Guarded.what(title: title, texts: description["texts"] as? [String] ?? [], buttons: buttons),
           !Guarded.dismisses(label) {
            throw Guarded.refusal("\"\(title)\" (buttons: \(buttons.joined(separator: ", ")))", guarded)
        }
        // Tapping the element (not a coordinate) keeps the tap in the alert's own coordinate space.
        Watch.shared.acting()
        onAlert(match.source, "the tap on the system alert's button") { match.element.buttons.matching(predicate).firstMatch.tap() }
        let gone = onAlert(match.source, "the check that the system alert closed") { match.element.waitForNonExistence(timeout: 5) }
        var result: [String: Any] = ["alert": description, "tapped": label, "source": match.source, "alertGone": gone, "changed": gone]
        if app.state == .runningForeground {
            let screen = try read(id, app)
            result["generation"] = screen.generation
            result["snapshot"] = render(screen, a)
        }
        return result
    }

    /// A system alert is SpringBoard's: reading or tapping one is watched like any SpringBoard query.
    private func onAlert<T>(_ source: String, _ what: String, _ body: () throws -> T) rethrows -> T {
        source == "system" ? try outside(what, body) : try body()
    }

    private func describe(alert: XCUIElement, source: String) throws -> [String: Any] {
        let snapshot = try alert.snapshot()
        var texts: [String] = []
        var buttons: [String] = []
        var stack: [any XCUIElementSnapshot] = [snapshot]
        while let node = stack.popLast() {
            switch node.elementType {
            case .staticText where !node.label.isEmpty && node.label != snapshot.label: texts.append(node.label)
            case .button where !node.label.isEmpty: buttons.append(node.label)
            default: break
            }
            stack.append(contentsOf: node.children.reversed())
        }
        return ["source": source, "kind": snapshot.elementType == .sheet ? "sheet" : "alert", "title": snapshot.label, "texts": texts, "buttons": buttons]
    }

    // MARK: - Screenshots and info

    private func frontmostAllowed() -> String? {
        config.allow.first { XCUIApplication(bundleIdentifier: $0).state == .runningForeground }
    }

    private func screenshot(_ a: Args) throws -> [String: Any] {
        // Never capture a notification banner, ours or another app's: wait for it to go, else refuse.
        let ownWait = PhoneNotices.waitForBannerToLeave(springboard: springboard)
        let banners = PhoneNotices.waitForAnyBanner(springboard: springboard)
        let bannerWait = ownWait + banners.waitedMs
        guard banners.clear else {
            throw RunnerError(409, "notification", "a notification is on screen (still there after 8 s); nothing was captured.")
        }
        do {
            try requireNoOverlay(target, during: nil)
        } catch let error as RunnerError {
            throw RunnerError(error.status, error.code, error.message + " Nothing was captured.")
        }
        guard let frontmost = frontmostAllowed() else {
            throw RunnerError(403, "not-allowed", "No allowlisted app is in front, so the screen could show anything; nothing was captured.")
        }
        let screens = XCUIScreen.screens
        var chosen: (index: Int, shot: XCUIScreenshot)?
        if screens.count == 1 {
            chosen = (0, screens[0].screenshot())
        } else {
            // Several screens (the iPhone Duo's two panels): the main screen is the cover panel, which
            // is black while the app is on the inner one. Take the screen the size of the app's window.
            let window = XCUIApplication(bundleIdentifier: frontmost).windows.firstMatch
            if window.exists {
                let size = window.frame.size
                let fits = { (s: CGSize) in
                    (abs(s.width - size.width) <= 1.5 && abs(s.height - size.height) <= 1.5)
                        || (abs(s.width - size.height) <= 1.5 && abs(s.height - size.width) <= 1.5)
                }
                for (i, screen) in screens.enumerated() {
                    let shot = screen.screenshot()
                    if fits(shot.image.size) {
                        chosen = (i, shot)
                        break
                    }
                }
            }
        }
        guard let (index, shot) = chosen else {
            throw RunnerError(500, "no-matching-screen", "No screen matches \(frontmost)'s window, so the capture could be the dark panel; nothing was kept.")
        }
        // Checked again after the capture: anything that changed in between discards it.
        guard frontmostAllowed() == frontmost, systemOverlay(front: frontmost) == nil, !PhoneNotices.anyBanner(springboard: springboard) else {
            throw RunnerError(409, "system-overlay", "The screen changed while it was captured (the app left the front, or the system covered it); the capture was discarded.")
        }
        let matchedWindow = screens.count > 1
        let image = shot.image
        let format = a.string("format") ?? "png"
        let data: Data
        switch format {
        case "png": data = shot.pngRepresentation
        case "jpeg": data = image.jpegData(compressionQuality: min(max(a.double("quality") ?? 0.7, 0.1), 1)) ?? Data()
        default: throw RunnerError.badRequest("format must be png or jpeg.")
        }
        return [
            "format": format,
            "width": Int((image.size.width * image.scale).rounded()),
            "height": Int((image.size.height * image.scale).rounded()),
            "pointWidth": image.size.width,
            "pointHeight": image.size.height,
            "scale": image.scale,
            "screen": index,
            "screens": screens.count,
            "matchedWindow": matchedWindow,
            "bannerWaitMs": bannerWait,
            "frontmost": frontmost,
            "bytes": data.count,
            "base64": data.base64EncodedString(),
        ]
    }

    private func info() -> [String: Any] {
        let device = UIDevice.current
        let screen = UIScreen.main
        var result: [String: Any] = [
            "runner": [
                "version": RunnerConfig.version,
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "os": device.systemVersion,
                "model": device.model,
            ],
            "deviceOrientation": orientationName(XCUIDevice.shared.orientation),
            "screens": XCUIScreen.screens.count,
            "runnerScreen": [
                "bounds": [screen.bounds.width, screen.bounds.height],
                "nativeBounds": [screen.nativeBounds.width, screen.nativeBounds.height],
                "scale": screen.scale,
            ],
            "target": target,
            "allow": config.allow,
            "readThrough": config.readThrough,
            "generation": refs.generation,
        ]
        if let hinge = hingeInfo() { result["hinge"] = hinge } else { result["hinge"] = NSNull() }
        var apps: [[String: Any]] = []
        for id in config.allow {
            let app = XCUIApplication(bundleIdentifier: id)
            let state = app.state
            var entry: [String: Any] = ["bundleId": id, "state": stateName(state)]
            if state == .runningForeground {
                let window = app.windows.firstMatch
                if window.exists {
                    let frame = window.frame
                    entry["window"] = [frame.minX, frame.minY, frame.width, frame.height]
                    entry["sizeClass"] = [Reader.sizeClassName(window.horizontalSizeClass), Reader.sizeClassName(window.verticalSizeClass)]
                    entry["layout"] = frame.width > frame.height ? "landscape" : "portrait"
                }
            }
            apps.append(entry)
        }
        result["apps"] = apps
        return result
    }

    /// `XCUIDevice.hinge` exists in newer Xcode SDKs only; reached by name so this still builds
    /// with Xcode 27.1. Read only: DuoBridge never sets the hinge on a physical device.
    private func hingeInfo() -> [String: Any]? {
        let device = XCUIDevice.shared as NSObject
        guard device.responds(to: NSSelectorFromString("hinge")) else { return ["available": false, "reason": "SDK has no XCUIDevice.hinge"] }
        guard let hinge = device.value(forKey: "hinge") as? NSObject else { return ["available": false, "reason": "device has no hinge"] }
        guard hinge.responds(to: NSSelectorFromString("angle")),
              let angle = (hinge.value(forKey: "angle") as? NSNumber)?.doubleValue else { return ["available": true] }
        return ["available": true, "radians": angle, "degrees": (angle * 180 / .pi * 10).rounded() / 10]
    }
}

private func ms(_ a: Date, _ b: Date) -> Int {
    Int((b.timeIntervalSince(a) * 1000).rounded())
}

func stateName(_ state: XCUIApplication.State) -> String {
    switch state {
    case .notRunning: return "notRunning"
    case .runningBackgroundSuspended: return "suspended"
    case .runningBackground: return "background"
    case .runningForeground: return "foreground"
    default: return "unknown"
    }
}

func orientationName(_ orientation: UIDeviceOrientation) -> String {
    switch orientation {
    case .portrait: return "portrait"
    case .portraitUpsideDown: return "portrait-upside-down"
    case .landscapeLeft: return "landscape-left"
    case .landscapeRight: return "landscape-right"
    case .faceUp: return "face-up"
    case .faceDown: return "face-down"
    default: return "unknown"
    }
}
