import Foundation
import UserNotifications
import XCTest

/// A value set from a completion handler on another queue and read on the main thread.
final class Box<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: T?

    func set(_ value: T) {
        lock.withLock { stored = value }
    }

    var value: T? {
        lock.withLock { stored }
    }

    /// Spins the main run loop until a value arrives or the timeout passes.
    @MainActor
    func wait(_ timeout: TimeInterval) -> T? {
        let deadline = Date(timeIntervalSinceNow: timeout)
        while value == nil, Date() < deadline {
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }
        return value
    }
}

/// The notification service is another process, and a call into it can block the thread that
/// makes it while the service doesn't answer. On the iOS 27.1 Duo simulator (2026-11-17) the
/// service twice stopped answering a permission read, and both times the runner stopped answering
/// in the command after it, one that made no XCTest query (a clear, a post). So every call into it
/// runs here, on one serial queue, never the main thread, and the main thread waits a bounded
/// time: a service that doesn't answer makes a notice "couldn't tell", never a runner that stops
/// answering, and the hinge can still be read while a person is asked. Serial, so a call that
/// never returns holds one thread rather than one per call.
enum NoticeService {
    private static let queue = DispatchQueue(label: "dev.duobridge.runner.notices")

    /// Runs `work` on the queue (it calls `done` with the answer) and waits up to `timeout`,
    /// spinning the main run loop; nil when the service didn't answer in time.
    @MainActor
    static func ask<T: Sendable>(_ timeout: TimeInterval, _ work: @escaping @Sendable (UNUserNotificationCenter, @escaping @Sendable (T) -> Void) -> Void) -> T? {
        let box = Box<T>()
        send { center in work(center) { box.set($0) } }
        return box.wait(timeout)
    }

    /// Runs `work` on the queue without waiting for it.
    @MainActor
    static func send(_ work: @escaping @Sendable (UNUserNotificationCenter) -> Void) {
        #if DEBUG && targetEnvironment(simulator)
        let stall = E2EStall.takeNotices()
        #else
        let stall: TimeInterval = 0
        #endif
        queue.async {
            if stall > 0 { Thread.sleep(forTimeInterval: stall) }
            let center = UNUserNotificationCenter.current()
            if center.delegate == nil { center.delegate = BannerDelegate.shared }
            work(center)
        }
    }
}

/// Presents our notifications as banners even if iOS counts the test runner as in the foreground
/// (then, without a delegate, it delivers them silently to Notification Center).
final class BannerDelegate: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let shared = BannerDelegate()

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }
}

/// Local notifications from the runner, so a request to the person ("please unfold the phone")
/// shows on the phone itself while the app under test stays in front. Public API only.
@MainActor
enum PhoneNotices {
    /// The request currently shown (or being shown again) on the phone; nil when none.
    static var activeText: String?
    /// The last request this runner posted, for checking that its banner has gone after a clear.
    static var lastPosted: String?

    /// The only title our notifications carry; a banner is ours only if it shows it.
    static let title = "DuoBridge"

    /// Whether our own banner (the request this runner posted) is on screen. SpringBoard is asked
    /// only whether an element exists whose label has that request's text together with our title
    /// (never text a caller chooses, so this can't look for other apps' notifications), counted;
    /// no label comes back to this code (XCTest fetches the tree to answer the query). Notification Center's list stays in SpringBoard's tree (hidden,
    /// in `SBCoverSheetWindow`) after it closes, with our notification in it, so only a match
    /// outside that window counts: a banner.
    static func showing(springboard: XCUIApplication) -> Bool {
        guard let text = activeText ?? lastPosted else { return false }
        let marker = String(text.prefix(40))
        return outsideNotificationCenter(springboard, NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", marker, title))
    }

    /// Waits (up to `timeout`) while our banner covers the top of the screen, so a tap, a snapshot's
    /// visibility or a screenshot isn't affected by it. Returns the time waited in ms.
    /// Whether any app's notification banner is on screen (ours included). SpringBoard is asked
    /// only whether a banner's own container exists, by identifier, outside Notification Center's
    /// hidden list; no text of it is read or kept.
    static func anyBanner(springboard: XCUIApplication, includingOurs: Bool = true) -> Bool {
        if includingOurs, showing(springboard: springboard) { return true }
        return outsideNotificationCenter(springboard, NSPredicate(
            format: "identifier CONTAINS[c] 'shortlook' OR identifier CONTAINS[c] 'bannerview' OR identifier ==[c] 'notification'"))
    }

    /// Whether something matching `predicate` exists in SpringBoard outside the hidden
    /// `SBCoverSheetWindow`: counted in all of SpringBoard and in that window; this code reads
    /// only the two counts.
    private static func outsideNotificationCenter(_ springboard: XCUIApplication, _ predicate: NSPredicate) -> Bool {
        outside("the check for a notification banner") {
            let all = springboard.descendants(matching: .any).matching(predicate).count
            guard all > 0 else { return false }
            let hidden = springboard.descendants(matching: .any).matching(identifier: "SBCoverSheetWindow")
                .descendants(matching: .any).matching(predicate).count
            return all > hidden
        }
    }

    /// Before a screenshot: waits (bounded) while any notification banner is on screen; true
    /// when none is left.
    static func waitForAnyBanner(springboard: XCUIApplication, timeout: TimeInterval = 8) -> (clear: Bool, waitedMs: Int) {
        let started = Date()
        while anyBanner(springboard: springboard) {
            if Date().timeIntervalSince(started) >= timeout { return (false, milliseconds(since: started)) }
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
        }
        return (true, milliseconds(since: started))
    }

    /// With `quiet`, the banner must also stay gone that long: a reminder posted just before a
    /// request is done can reach the screen a second or two after it was cleared.
    static func waitForBannerToLeave(springboard: XCUIApplication, timeout: TimeInterval = 8, quiet: TimeInterval = 0) -> Int {
        guard activeText != nil else { return 0 }
        let started = Date()
        var goneSince: Date?
        while Date().timeIntervalSince(started) < timeout + quiet {
            if showing(springboard: springboard) {
                goneSince = nil
            } else {
                goneSince = goneSince ?? Date()
                if Date().timeIntervalSince(goneSince!) >= quiet { break }
            }
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
        }
        return milliseconds(since: started)
    }

    static func handle(_ a: Args, springboard: XCUIApplication) throws -> [String: Any] {
        let id = a.string("id") ?? "duobridge-request"
        switch a.string("action") ?? "status" {
        case "authorize":
            // Shows iOS's permission prompt the first time; a person answers it.
            NoticeService.send { $0.requestAuthorization(options: [.alert, .sound]) { _, _ in } }
            return ["requested": true]
        case "status":
            return ["authorization": authorization()]
        case "post":
            let text = try a.requireString("text")
            let status = authorization()
            guard status == "authorized" || status == "provisional" else {
                if status == "unknown" {
                    throw RunnerError(409, "permission-unknown", "The runner's notification permission couldn't be read (the system didn't answer within 5 s), so no banner was posted.")
                }
                throw RunnerError(409, "not-authorized", "No permission to post a banner: notifications for the runner are \(status); authorize first.")
            }
            let title = Self.title
            let error: String? = NoticeService.ask(5) { center, done in
                let content = UNMutableNotificationContent()
                content.title = title
                content.body = text
                content.sound = .default
                content.interruptionLevel = .active
                center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { error in
                    done(error?.localizedDescription ?? "")
                }
            }
            if let error, !error.isEmpty { throw RunnerError(500, "notify-failed", error) }
            // Posted, or perhaps posted: either way a banner may come, so screenshots and taps wait for it.
            activeText = text
            lastPosted = text
            guard error != nil else {
                throw RunnerError(409, "notify-no-answer", "The notification service didn't answer within 5 s, so whether the request shows on the phone can't be told.")
            }
            log("DUOBRIDGE_NOTICE posted \(id)")
            let delivered: Int? = NoticeService.ask(3) { center, done in
                center.getDeliveredNotifications { list in done(list.filter { $0.request.identifier == id }.count) }
            }
            return ["posted": id, "delivered": delivered ?? -1]
        case "clear":
            let removed: Bool? = NoticeService.ask(5) { center, done in
                center.removeDeliveredNotifications(withIdentifiers: [id])
                center.removePendingNotificationRequests(withIdentifiers: [id])
                done(true)
            }
            // Removing it doesn't take a banner off the screen at once; wait for it to go.
            let waited = waitForBannerToLeave(springboard: springboard, quiet: 3)
            activeText = nil
            log("DUOBRIDGE_NOTICE cleared \(id) removed=\(removed == true)")
            var result: [String: Any] = ["cleared": id, "removed": removed == true, "bannerWaitMs": waited]
            if removed == nil { result["note"] = "The notification service didn't answer within 5 s; the request may still be in Notification Center." }
            return result
        case "settle":
            let own = waitForBannerToLeave(springboard: springboard)
            let any = waitForAnyBanner(springboard: springboard)
            return ["bannerWaitMs": own + any.waitedMs, "bannerGone": any.clear]
        case "showing":
            return ["showing": showing(springboard: springboard)]
        default:
            throw RunnerError.badRequest("action must be authorize, status, post, clear, settle or showing.")
        }
    }

    /// "unknown" when the service didn't answer within 5 s.
    private static func authorization() -> String {
        let name: String? = NoticeService.ask(5) { center, done in
            center.getNotificationSettings { settings in
                let name = switch settings.authorizationStatus {
                case .notDetermined: "not-determined"
                case .denied: "denied"
                case .authorized: "authorized"
                case .provisional: "provisional"
                case .ephemeral: "ephemeral"
                @unknown default: "unknown"
                }
                done(name)
            }
        }
        return name ?? "unknown"
    }
}
