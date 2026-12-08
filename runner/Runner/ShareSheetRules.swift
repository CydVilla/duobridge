import CoreGraphics
import Foundation

// BEGIN SHARE SHEET RULES
/// The share sheet's rules that decide on frames and flags alone, apart from XCUITest, so that
/// `npm run test:sheet` (scripts/share-sheet-rules-test.mjs) compiles this region for the Mac and
/// checks them. The runner applies them in `ShareSheetProcess` (Snapshot.swift) and in `find`,
/// `locate` and `hitProblem` (Driver.swift).
enum ShareSheetRules {
    /// The only process whose screen the runner may read besides the allowed apps: the system's
    /// share sheet's own (owner, 2026-11-28), and only when the session's `readThrough` lists it.
    static let processId = "com.apple.SharingUIService"

    /// Whether the session's `readThrough` (exact bundle ids, from the owner's config) lets the
    /// runner read `bundleId`. Exact, no wildcard, nothing implied.
    static func readable(_ bundleId: String, readThrough: [String]) -> Bool {
        readThrough.contains(bundleId)
    }

    /// Why the sheet is left unread when `readThrough` doesn't list the process.
    static func notAllowedNote(_ bundleId: String) -> String {
        "reading \(bundleId) isn't allowed (add it to readThrough in config.json; on a phone, also name the phone in readThroughPhones)"
    }

    /// Element types that take a touch, by `ElementTypes.name`: the one list. `Driver.touchable`
    /// (what a touch's point may land on) is made from it, and an element of these types under the
    /// sheet's container counts as something of the sheet even with no label.
    static let touchable: Set<String> = [
        "button", "cell", "link", "text-field", "secure-field", "search-field", "text-view", "switch",
        "toggle", "slider", "stepper", "segmented", "tab", "menu-item", "checkbox", "radio", "popup-button",
        "menu-button", "toolbar-button", "key", "picker-wheel", "date-picker", "increment", "decrement",
    ]

    /// An element under the sheet's container in the app's own tree: its type's name, whether it
    /// carries a label, identifier, value or placeholder, and its frame in screen coordinates.
    struct Held: Sendable {
        let type: String
        let hasText: Bool
        let frame: CGRect
    }

    /// Whether the app's own tree holds the sheet's contents: something under the container that
    /// carries text or takes a touch, with a frame of at least 1×1 on screen. Wrappers alone don't
    /// count: on a physical Duo (2026-11-29) the container held a chain of three
    /// to five unlabelled `other` elements, the last sometimes 0×0, while the sheet showed fully,
    /// and the old rule (any child at all) took that for the app's own read.
    static func appHolds(_ held: [Held], screen: CGRect) -> Bool {
        held.contains { e in
            (e.hasText || touchable.contains(e.type)) && e.frame.width >= 1 && e.frame.height >= 1
                && !e.frame.intersection(screen).isEmpty
        }
    }

    /// What a read does with a share sheet's container on screen.
    enum ContainerRead: Equatable, Sendable {
        /// The app's tree holds its contents (the simulators): they are read as the app's.
        case app
        /// It doesn't, and `readThrough` lists the process: read through it (route 1).
        case process
        /// It doesn't, and the process may not be read: unread, and the header says why.
        case unread(String)
    }

    static func containerRead(held: [Held], screen: CGRect, readThrough: [String], bundleId: String = processId) -> ContainerRead {
        if appHolds(held, screen: screen) { return .app }
        return readable(bundleId, readThrough: readThrough) ? .process : .unread(notAllowedNote(bundleId))
    }

    /// Where a window of the sheet's own process sits against the sheet's container, both as
    /// XCUITest reports them in screen points.
    enum Placement: Equatable, Sendable {
        /// Its frame is the container's: it is in screen coordinates already.
        case same
        /// At (0,0) with the container's size: in the container's own coordinates, moved by the
        /// container's origin as any other view another process draws (`Reader.remoteOrigin`).
        case atOrigin
        /// Anywhere else (full-screen, offset, another size): its contents can't be placed on the
        /// screen, so nothing of it is used.
        case elsewhere
    }

    static func placement(window: CGRect, sheet: CGRect) -> Placement {
        let tolerance: CGFloat = 1
        let sameSize = abs(window.width - sheet.width) <= tolerance && abs(window.height - sheet.height) <= tolerance
        guard sameSize, sheet.width >= 1, sheet.height >= 1 else { return .elsewhere }
        if abs(window.minX - sheet.minX) <= tolerance, abs(window.minY - sheet.minY) <= tolerance { return .same }
        if abs(window.minX) < 0.5, abs(window.minY) < 0.5 { return .atOrigin }
        return .elsewhere
    }

    /// Which of the process's windows go under the container (by index), or why none does. A
    /// window that isn't `.same` or `.atOrigin` is never used: on the unfolded Duo the sheet is a
    /// popover near the top, and a full-screen window with contents in the sheet's own coordinates
    /// would put every element one row off and still inside the sheet (review M3, 2026-11-28).
    /// More than one placed window with something in it is never used either: the tree's order
    /// says nothing about which of them is in front (review S5, 2026-11-29; the simulators showed
    /// one). `labelled[i]`: whether window `i` holds anything with a label or identifier.
    static func accept(windows: [CGRect], labelled: [Bool], sheet: CGRect, bundleId: String = processId) -> (accepted: [Int], note: String?) {
        let placed = windows.indices.filter { placement(window: windows[$0], sheet: sheet) != .elsewhere }
        if placed.isEmpty {
            let shown = windows.prefix(4).map(rect).joined(separator: ", ") + (windows.count > 4 ? ", …" : "")
            return ([], "\(bundleId)'s window\(windows.count == 1 ? "" : "s") \(windows.isEmpty ? "(none)" : shown) "
                + "\(windows.count == 1 ? "isn't" : "aren't") the sheet's frame \(rect(sheet)) or at (0,0) with its size, "
                + "so \(windows.count == 1 ? "its" : "their") contents can't be placed on the screen; the sheet is left unread")
        }
        let used = placed.filter { $0 < labelled.count && labelled[$0] }
        if used.isEmpty {
            return ([], "\(bundleId) shows nothing with a label or identifier over the sheet (\(windows.count) window(s))")
        }
        if used.count > 1 {
            return ([], "\(bundleId) has \(used.count) windows on the sheet's frame \(rect(sheet)) with something in them, "
                + "and which one is in front isn't known; the sheet is left unread")
        }
        return (used, nil)
    }

    /// Where a subtree's own coordinates start, when it is a view drawn by another process: the
    /// system's share sheet (`ShareSheet.RemoteContainerView`) reports its elements relative to
    /// its own top left, not the screen. Seen on the iPhone 17 Pro simulator, iOS 26.5, 2026-11-28:
    /// the container at (9,498 384×367), the first element inside it at (0,0 384×367), the
    /// "Reminders" cell at (18,104) though the screenshot shows it at (27,602). Taps aimed there
    /// landed above the sheet (on a phone, on the sheet's people row). Recognised as a child the
    /// same size as its parent at (0,0) while the parent isn't at (0,0), a shape a child in the
    /// same coordinates can't have; that child and everything under it is moved by the parent's
    /// origin. Nil when the child is in its parent's coordinates. (`Reader.remoteOrigin` applies
    /// it; it is here so `npm run test:sheet` checks it with the process's windows.)
    static func remoteOrigin(child: CGRect, parent: CGRect) -> CGPoint? {
        let tolerance: CGFloat = 1
        guard parent.width >= 1, parent.height >= 1,
              abs(child.minX) < 0.5, abs(child.minY) < 0.5,
              abs(child.width - parent.width) <= tolerance, abs(child.height - parent.height) <= tolerance,
              abs(parent.minX) >= 0.5 || abs(parent.minY) >= 0.5
        else { return nil }
        return parent.origin
    }

    /// Whether what the process shows lies where the sheet is: false once the visible middle of
    /// any of its labelled elements is outside the sheet's frame (1 pt slack). Its windows are
    /// placed by their frames only (`accept`); their contents may still come in another space (in
    /// the sheet's own coordinates under a window on the sheet's frame, or in the screen's under
    /// a window at (0,0)), and then a touch aimed at one cell lands on another, a person's
    /// included. A real sheet's visible contents sit inside it, and a consistent offset pushes
    /// some of them out (review M3, 2026-11-29). Then nothing read through the process is
    /// touched. `middles`: the middles of the visible parts of its labelled elements.
    static func misplaced(sheet: CGRect, middles: [CGPoint]) -> Bool {
        let area = sheet.insetBy(dx: -1, dy: -1)
        return middles.contains { !area.contains($0) }
    }

    /// Why an element read through the process isn't touched when its contents are misplaced.
    static func misplacedRefusal(_ element: String, sheet: CGRect) -> String {
        "Not touched: \(element) is in the share sheet, read through its own process, but what that process shows lies "
            + "outside the sheet's frame \(rect(sheet)), so its frames can't be trusted; nothing read through it is touched."
    }

    /// An explicit index picks by position among the matches; across the two processes a position
    /// doesn't tell an app from a person of the same name, so it is refused when any match was
    /// read through the sheet's process (review S5, 2026-11-29): the caller passes a ref instead.
    static func indexRefused(fromProcess: [Bool]) -> Bool {
        fromProcess.contains(true)
    }

    /// Several elements match a selector without an index: the one visible match is meant, unless
    /// any match was read through the sheet's process. Across two processes what is visible says
    /// nothing about which is meant (an app's "Notes" scrolled out of the apps row, a person
    /// named Notes in view): then none is picked and the tap is refused as ambiguous (review S5).
    static func tieBreak(visible: [Bool], fromProcess: [Bool]) -> Int? {
        guard !fromProcess.contains(true) else { return nil }
        let shown = visible.indices.filter { visible[$0] }
        return shown.count == 1 ? shown[0] : nil
    }

    /// An element read through the sheet's process is touched only where it is drawn: off screen
    /// (or with `via element`), XCUITest would look for it in the app under test, not in the
    /// sheet's process, so it is refused (review S5).
    static func offScreenRefused(fromProcess: Bool, visible: Bool, viaElement: Bool) -> Bool {
        fromProcess && (!visible || viaElement)
    }

    /// A touch whose point lies inside the share sheet must be aimed at something in the sheet:
    /// an element of the app behind it, or the container itself, would get a touch that lands on
    /// whatever the sheet shows there (when the sheet is unread, nothing tells what; review S6).
    static func outsideSheet(point: CGPoint, sheet: CGRect?, targetInSheet: Bool) -> Bool {
        guard let sheet, sheet.width >= 1, sheet.height >= 1 else { return false }
        return sheet.insetBy(dx: -0.5, dy: -0.5).contains(point) && !targetInSheet
    }

    /// Whether element `target` is part of the share sheet, in a read where `parent[i]` is element
    /// i's parent, `wraps[i]` says it is a popover, sheet, alert or dialog, and `frames[i]` is its
    /// frame: under the sheet's container, or the sheet's own chrome the app draws (a Close
    /// button, say): under the innermost such element that holds the container, only when that
    /// element is the sheet's own (its frame the container's, within 1 pt, as the unfolded Duo
    /// simulator's popover was) and the target's frame lies inside it. So an app's own popover
    /// that holds the container, and a full-screen dismiss region under the sheet's popover, don't
    /// count (review S2, 2026-11-29). Never the container itself or anything that holds it, whose
    /// middle is wherever the sheet happens to be.
    static func inSheet(target: Int, container: Int, parent: [Int?], wraps: [Bool], frames: [CGRect]) -> Bool {
        func ancestors(_ i: Int) -> [Int] {
            var out: [Int] = []
            var p = i < parent.count ? parent[i] : nil
            while let a = p, out.count < parent.count {
                out.append(a)
                p = a < parent.count ? parent[a] : nil
            }
            return out
        }
        let up = ancestors(target)
        if up.contains(container) { return true }
        guard target != container, !ancestors(container).contains(target) else { return false }
        guard let wrapper = ancestors(container).first(where: { $0 < wraps.count && wraps[$0] }), up.contains(wrapper),
              wrapper < frames.count, container < frames.count, target < frames.count
        else { return false }
        let tolerance: CGFloat = 1
        let (w, c) = (frames[wrapper], frames[container])
        let sheetsOwn = abs(w.minX - c.minX) <= tolerance && abs(w.minY - c.minY) <= tolerance
            && abs(w.width - c.width) <= tolerance && abs(w.height - c.height) <= tolerance
        return sheetsOwn && w.insetBy(dx: -tolerance, dy: -tolerance).contains(frames[target])
    }

    static func rect(_ r: CGRect) -> String {
        "(\(Int(r.minX.rounded())),\(Int(r.minY.rounded())) \(Int(r.width.rounded()))×\(Int(r.height.rounded())))"
    }
}
// END SHARE SHEET RULES
