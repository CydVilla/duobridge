import XCTest

/// One element from a read of an app's accessibility tree.
struct Element {
    var ref = 0
    let index: Int
    let parent: Int?
    let depth: Int
    let childCount: Int
    let type: XCUIElement.ElementType
    let identifier: String
    let label: String
    let value: String
    let placeholder: String
    /// Screen coordinates in points.
    let frame: CGRect
    /// The frame clipped by the app's window, scrolling ancestors and anything drawn over it
    /// (the keyboard, an alert); null when hidden.
    var visibleFrame: CGRect
    /// The type of what covers the element completely, when that's why it isn't visible.
    var coveredBy: String?
    let enabled: Bool
    let selected: Bool
    let focused: Bool
    /// How far its frame was moved from what XCUITest reported: non-zero inside a view another
    /// process draws (the share sheet), whose elements come in that view's own coordinates.
    var shifted: CGPoint = .zero
    /// Read through the share sheet's own process (`ShareSheetProcess`), not the app's tree.
    var fromProcess = false
    /// What the element is, for keeping its ref from one read to the next.
    var key = ""
    /// Included in the default (compact) snapshot.
    var shown = false
    var indent = 0

    var visible: Bool { !visibleFrame.isNull && visibleFrame.width >= 1 && visibleFrame.height >= 1 }
    var hitPoint: CGPoint { CGPoint(x: visibleFrame.midX, y: visibleFrame.midY) }
}

/// One read of an app.
struct Screen {
    let bundleId: String
    var generation = 0
    var elements: [Element]
    let window: CGRect
    let horizontalSizeClass: String
    let verticalSizeClass: String
    let truncated: Bool
    let readMs: Int
    var signature = ""
    /// The system's share sheet over the app, when one is: where it is and how its contents were read.
    var shareSheet: ShareSheetRead?

    var shownVisible: [Element] { elements.filter { $0.shown && $0.visible } }
}

/// How a share sheet's contents were read.
struct ShareSheetRead {
    /// The `ShareSheet.RemoteContainerView` element, in screen coordinates.
    let container: Int
    let frame: CGRect
    /// "app": its elements came in the app's own tree (the simulators); "process": read through
    /// the sheet's own process; "none": unread (the app's tree holds nothing usable in it: nothing
    /// at all on the physical Duo on 2026-11-28, only empty wrappers on 2026-11-29,
    /// `ShareSheetRules.appHolds`; and the process wasn't read or gave nothing that can be placed),
    /// so nothing in it can be found or touched by ref or label.
    let source: String
    /// Why the process read found nothing, when it didn't. Frames and states only, never what the
    /// sheet shows.
    let note: String?
    /// Read through the process, but a labelled element's visible middle lies outside the sheet
    /// (`ShareSheetRules.misplaced`): its frames can't be trusted, and nothing read through the
    /// process is touched.
    var misplaced = false
}

/// The system process that draws the share sheet's contents: `com.apple.SharingUIService`. Found
/// in the iOS 26.5 and 27.1 simulator runtimes, where it is the hidden app that declares the
/// share sheet's scene role (`UISceneSessionRoleShareSheet`) and the service
/// `com.apple.sharinguiservice.sharesheet-service`, and seen running while the sheet is up
/// (docs/research.md, 2026-11-28, "The share sheet's own process"). Read with public XCUITest
/// (`XCUIApplication(bundleIdentifier:)`, `snapshot()`), only when the session's `readThrough`
/// lists it (the owner's config, off by default; owner's yes, 2026-11-28), only while the allowed
/// app in front shows a share sheet whose contents its own tree doesn't hold, and only the windows
/// that sit exactly on that sheet (`ShareSheetRules.accept`); never touched except through the
/// app's own touches and checks.
enum ShareSheetProcess {
    static let bundleId = ShareSheetRules.processId
    static let containerId = "ShareSheet.RemoteContainerView"
    /// The session's `readThrough`, from the host at launch (`DUOBRIDGE_READ_THROUGH`); a request
    /// can't change it.
    @MainActor static var readThrough: [String] = []

    /// The process's windows that sit on the sheet, or why there are none.
    @MainActor
    static func windows(over sheet: CGRect) -> (nodes: [any XCUIElementSnapshot], note: String?) {
        // Off unless the owner's config lists it: then nothing of the process is asked, not even its state.
        guard ShareSheetRules.readable(bundleId, readThrough: readThrough) else {
            return ([], ShareSheetRules.notAllowedNote(bundleId))
        }
        let app = XCUIApplication(bundleIdentifier: bundleId)
        let state = app.state
        guard state == .runningForeground || state == .runningBackground else {
            return ([], "\(bundleId) is \(stateName(state))")
        }
        // A query that fails records an XCTest issue; this read's own issues stay out of the command's.
        let earlier = IssueSink.shared.take()
        defer {
            _ = IssueSink.shared.take()
            for issue in earlier { IssueSink.shared.add(issue) }
        }
        let root: (any XCUIElementSnapshot)?
        do {
            root = try outside("reading the share sheet through \(bundleId)") { try app.snapshot() }
        } catch {
            return ([], "\(bundleId) couldn't be read: \(error.localizedDescription)")
        }
        guard let root else { return ([], "\(bundleId) gave no tree") }
        // Only a window whose frame is the sheet's, or at (0,0) with its size, can be placed on the
        // screen; any other leaves the sheet unread (review M3).
        let windows = root.children
        let (accepted, note) = ShareSheetRules.accept(windows: windows.map { Reader.finite($0.frame) }, labelled: windows.map { hasContent($0) }, sheet: sheet)
        return (accepted.map { windows[$0] }, note)
    }

    @MainActor
    static func hasContent(_ node: any XCUIElementSnapshot, depth: Int = 0) -> Bool {
        if depth > 0, !node.label.isEmpty || !node.identifier.isEmpty { return true }
        guard depth < 40 else { return false }
        return node.children.contains { hasContent($0, depth: depth + 1) }
    }
}

/// Reads the whole tree with one `snapshot()` call and walks it in memory: per-element queries
/// would each be a round trip to the app.
@MainActor
enum Reader {
    static let maxElements = 6000
    static let maxDepth = 80

    private struct Pending {
        let node: any XCUIElementSnapshot
        let parent: Int?
        let depth: Int
        let clip: CGRect
        /// Added to every frame in this subtree (see `remoteOrigin`).
        let shift: CGPoint
        var fromProcess = false
    }

    /// Where a subtree's own coordinates start, when it is a view drawn by another process (the
    /// share sheet's container): `ShareSheetRules.remoteOrigin`, which says what was seen.
    static func remoteOrigin(child: CGRect, parent: CGRect) -> CGPoint? {
        ShareSheetRules.remoteOrigin(child: child, parent: parent)
    }

    /// Off only for the end-to-end check, to see the tap check refuse frames from another space.
    static var remapRemoteViews = true

    /// How a share sheet's contents are read. "auto": from the app's tree, else through the sheet's
    /// own process (when `readThrough` allows it). Tests only (simulators, DUOBRIDGE_E2E=1), to see
    /// on a simulator what the physical Duo shows: "process" drops what the app's tree holds of the
    /// sheet, so it is read through the process, or left unread when `readThrough` doesn't list it.
    enum ShareRoute: String { case auto, process }
    static var shareRoute = ShareRoute.auto

    static func read(_ app: XCUIApplication, bundleId: String) throws -> Screen {
        let started = Date()
        let root: any XCUIElementSnapshot
        do {
            root = try app.snapshot()
        } catch {
            throw RunnerError(503, "snapshot-failed", "Could not read \(bundleId): \(error.localizedDescription)")
        }
        let window = finite(root.frame)
        var elements: [Element] = []
        elements.reserveCapacity(256)
        var truncated = false
        // The first window's size classes are the app's (the application element's are unspecified).
        var sizeClasses: (String, String)?
        var stack = [Pending(node: root, parent: nil, depth: 0, clip: window, shift: .zero)]
        var shareSheet: ShareSheetRead?
        while let item = stack.popLast() {
            if elements.count >= maxElements {
                truncated = true
                break
            }
            let node = item.node
            let raw = finite(node.frame)
            var shift = item.shift
            if remapRemoteViews, let p = item.parent, let origin = remoteOrigin(child: raw, parent: elements[p].frame) {
                shift = origin
            }
            let frame = raw.offsetBy(dx: shift.x, dy: shift.y)
            var children = node.children
            let index = elements.count
            var childrenFromProcess = item.fromProcess
            // The process's windows, put under the container: placed in screen coordinates by
            // `accept`, so they start with no shift of their own (review M3); one at (0,0) with the
            // container's size is moved by the container's origin (`remoteOrigin`, below).
            var processWindows = false
            // Only a container that is on screen counts: one left in the tree while the sheet
            // closes, or off screen, is read as nothing (review S6).
            if shareSheet == nil, !item.fromProcess, node.identifier == ShareSheetProcess.containerId, frame.width >= 1, frame.height >= 1,
               !frame.intersection(item.clip).isEmpty {
                if shareRoute != .auto { children = [] }
                let inside = heldElements(under: children, parent: frame, shift: shift)
                switch ShareSheetRules.containerRead(held: inside, screen: item.clip, readThrough: ShareSheetProcess.readThrough) {
                case .app:
                    shareSheet = ShareSheetRead(container: index, frame: frame, source: "app", note: nil)
                case .unread(let note):
                    // Empty wrappers aren't kept: a tap on one would land on whatever the sheet shows there.
                    children = []
                    shareSheet = ShareSheetRead(container: index, frame: frame, source: "none", note: note)
                case .process:
                    // Its contents aren't in the app's tree (as on a physical Duo): read the
                    // process that draws them (readThrough lists it).
                    let remote = ShareSheetProcess.windows(over: frame)
                    children = remote.nodes
                    childrenFromProcess = !remote.nodes.isEmpty
                    processWindows = !remote.nodes.isEmpty
                    shareSheet = ShareSheetRead(container: index, frame: frame, source: remote.nodes.isEmpty ? "none" : "process", note: remote.note)
                }
            }
            if sizeClasses == nil, node.elementType == .window {
                sizeClasses = (sizeClassName(node.horizontalSizeClass), sizeClassName(node.verticalSizeClass))
            }
            elements.append(Element(
                index: index,
                parent: item.parent,
                depth: item.depth,
                childCount: children.count,
                type: node.elementType,
                identifier: node.identifier,
                label: node.label,
                value: describe(node.value),
                placeholder: node.placeholderValue ?? "",
                frame: frame,
                visibleFrame: frame.intersection(item.clip),
                enabled: node.isEnabled,
                selected: node.isSelected,
                focused: node.hasFocus,
                shifted: shift,
                fromProcess: item.fromProcess
            ))
            if item.depth >= maxDepth {
                if !children.isEmpty { truncated = true }
                continue
            }
            let clip = clipsChildren(node.elementType) ? item.clip.intersection(frame) : item.clip
            for child in children.reversed() {
                stack.append(Pending(node: child, parent: index, depth: item.depth + 1, clip: clip, shift: processWindows ? .zero : shift, fromProcess: childrenFromProcess))
            }
        }
        decorate(&elements)
        // Read through the process: what it shows must lie where the sheet is (review M3).
        if let sheet = shareSheet, sheet.source == "process" {
            let middles = elements.filter { $0.fromProcess && $0.visible && (!$0.label.isEmpty || !$0.identifier.isEmpty) }.map(\.hitPoint)
            shareSheet?.misplaced = ShareSheetRules.misplaced(sheet: sheet.frame, middles: middles)
        }
        // The application element's frame can be in the panel's native space (the unfolded iPhone
        // Duo reports 669×951 while the UI is 951×669); its first window is in the interface's space,
        // like every element in it, so that's the window snapshots report and points are checked against.
        let windowFrame = elements.first(where: { $0.type == .window && $0.frame.width > 0 && $0.frame.height > 0 })?.frame ?? window
        return Screen(
            bundleId: bundleId,
            elements: elements,
            window: windowFrame,
            horizontalSizeClass: sizeClasses?.0 ?? sizeClassName(root.horizontalSizeClass),
            verticalSizeClass: sizeClasses?.1 ?? sizeClassName(root.verticalSizeClass),
            truncated: truncated,
            readMs: milliseconds(since: started),
            shareSheet: shareSheet
        )
    }

    /// What the app's tree holds under a share sheet's container, for `ShareSheetRules.containerRead`:
    /// every element's type, whether it carries text, and its frame moved as the walk moves it.
    static func heldElements(under nodes: [any XCUIElementSnapshot], parent: CGRect, shift: CGPoint, depth: Int = 0) -> [ShareSheetRules.Held] {
        guard depth < 40 else { return [] }
        var out: [ShareSheetRules.Held] = []
        for node in nodes {
            let raw = finite(node.frame)
            let s = remapRemoteViews ? remoteOrigin(child: raw, parent: parent) ?? shift : shift
            let frame = raw.offsetBy(dx: s.x, dy: s.y)
            let text = !node.label.isEmpty || !node.identifier.isEmpty || !describe(node.value).isEmpty || !(node.placeholderValue ?? "").isEmpty
            out.append(ShareSheetRules.Held(type: ElementTypes.name(node.elementType), hasText: text, frame: frame))
            out += heldElements(under: node.children, parent: frame, shift: s, depth: depth + 1)
            if out.count >= maxElements { break }
        }
        return out
    }

    static func describe(_ value: Any?) -> String {
        switch value {
        case nil: return ""
        case let text as String: return text
        case let number as NSNumber: return number.stringValue
        case let other?: return String(describing: other)
        }
    }

    static func finite(_ rect: CGRect) -> CGRect {
        let parts = [rect.origin.x, rect.origin.y, rect.width, rect.height]
        return parts.allSatisfy(\.isFinite) ? rect : .zero
    }

    static func clipsChildren(_ type: XCUIElement.ElementType) -> Bool {
        switch type {
        case .scrollView, .table, .collectionView, .webView: return true
        default: return false
        }
    }

    static func sizeClassName(_ value: XCUIElement.SizeClass) -> String {
        switch value {
        case .compact: return "compact"
        case .regular: return "regular"
        default: return "unspecified"
        }
    }

    /// The keyboard and UIKit's input views around it: drawn over the app, and noise in a snapshot.
    static func isKeyboardLike(_ e: Element) -> Bool {
        e.type == .keyboard || e.identifier == "inputView" || e.identifier == "SystemInputAssistantView"
    }

    /// Bars that stay put while content scrolls under them. SwiftUI also reports a window-sized
    /// "Toolbar" container, which covers nothing.
    static func isBar(_ e: Element) -> Bool {
        e.type == .navigationBar || e.type == .tabBar || (e.type == .toolbar && e.frame.height < 200)
    }

    /// Things drawn over everything before them in the tree.
    static func occludes(_ e: Element) -> Bool {
        isKeyboardLike(e) || [.alert, .sheet, .popover, .dialog].contains(e.type)
    }

    static func isAncestor(_ a: Int, of i: Int, in elements: [Element]) -> Bool {
        var parent = elements[i].parent
        while let p = parent {
            if p == a { return true }
            parent = elements[p].parent
        }
        return false
    }

    /// Removes a band covered by `cover` when it spans the whole width or height of `rect`.
    static func subtract(_ cover: CGRect, from rect: CGRect) -> CGRect {
        guard !rect.isNull, rect.intersects(cover) else { return rect }
        if cover.contains(rect) { return .null }
        var out = rect
        if cover.minX <= rect.minX, cover.maxX >= rect.maxX {
            if cover.minY <= rect.minY { out.size.height = rect.maxY - cover.maxY; out.origin.y = cover.maxY }
            else if cover.maxY >= rect.maxY { out.size.height = cover.minY - rect.minY }
        } else if cover.minY <= rect.minY, cover.maxY >= rect.maxY {
            if cover.minX <= rect.minX { out.size.width = rect.maxX - cover.maxX; out.origin.x = cover.maxX }
            else if cover.maxX >= rect.maxX { out.size.width = cover.minX - rect.minX }
        }
        return out.width > 0 && out.height > 0 ? out : .null
    }

    /// Which elements the compact snapshot shows, their indentation, and their keys.
    static func decorate(_ elements: inout [Element]) {
        // Anything later in the tree that occludes (the keyboard, an alert) is drawn over an element;
        // navigation, tab and tool bars are drawn over the content scrolling under them.
        var scroller = [Int?](repeating: nil, count: elements.count)
        var window = [Int?](repeating: nil, count: elements.count)
        for i in elements.indices {
            guard let p = elements[i].parent else { continue }
            scroller[i] = clipsChildren(elements[p].type) ? p : scroller[p]
            window[i] = elements[p].type == .window ? p : window[p]
        }
        let occluders = elements.indices.filter { (occludes(elements[$0]) || isBar(elements[$0])) && elements[$0].visible }
        let screenFrame = elements.first?.frame ?? .null
        for o in occluders {
            let bar = isBar(elements[o])
            var cover = elements[o].visibleFrame
            // A bar's background reaches the edge it sits on (under the status area, say): the
            // window's, or that of the popover, sheet or other process's view it is in (the share
            // sheet's header bar sits in the lower half of the screen and covers only its own top).
            var edges = screenFrame
            var up = elements[o].parent
            while let u = up {
                if Driver.holdsTouches(elements[u]), elements[u].type != .window, elements[u].frame.width >= 1, elements[u].frame.height >= 1 {
                    let f = elements[o].frame
                    if elements[u].frame.contains(CGPoint(x: f.midX, y: f.midY)) { edges = elements[u].frame }
                    break
                }
                up = elements[u].parent
            }
            if bar, !edges.isNull {
                cover = cover.midY < edges.midY
                    ? CGRect(x: cover.minX, y: edges.minY, width: cover.width, height: cover.maxY - edges.minY)
                    : CGRect(x: cover.minX, y: cover.minY, width: cover.width, height: edges.maxY - cover.minY)
            }
            // A bar covers what scrolls under it: content of a scroll view in its window that reaches under it.
            func covered(_ i: Int) -> Bool {
                guard bar else { return i < o }
                guard let sc = scroller[i], window[sc] == window[o], !isAncestor(sc, of: o, in: elements) else { return false }
                return elements[sc].frame.intersects(cover)
            }
            for i in elements.indices where i != o && covered(i) && elements[i].visible && !isAncestor(i, of: o, in: elements) {
                let clipped = subtract(cover, from: elements[i].visibleFrame)
                elements[i].visibleFrame = clipped
                if clipped.isNull { elements[i].coveredBy = isKeyboardLike(elements[o]) ? "keyboard" : ElementTypes.name(elements[o].type) }
            }
        }

        var shownAncestor = [Int?](repeating: nil, count: elements.count)
        var inKeyboard = [Bool](repeating: false, count: elements.count)
        for i in elements.indices {
            let element = elements[i]
            let parent = element.parent
            let ancestor: Int? = parent.flatMap { p in elements[p].shown ? p : shownAncestor[p] }
            shownAncestor[i] = ancestor
            let parentInKeyboard = parent.map { inKeyboard[$0] || isKeyboardLike(elements[$0]) } ?? false
            inKeyboard[i] = parentInKeyboard

            var show = shows(element) && !parentInKeyboard
            // A button's own text repeats its label; show the button only.
            if show, element.type == .staticText || element.type == .image,
               let a = ancestor, elements[a].label == element.label {
                show = false
            }
            elements[i].shown = show
            elements[i].indent = ancestor.map { elements[$0].indent + 1 } ?? 0
            elements[i].key = key(for: element, parentKey: parent.map { elements[$0].key })
        }
        // Elements that share a key (two "Delete" buttons) are told apart by the nearest ancestor
        // with an identifier or label of its own (the row each is in), where that settles it.
        var counts: [String: Int] = [:]
        for e in elements { counts[e.key, default: 0] += 1 }
        for i in elements.indices where counts[elements[i].key, default: 0] > 1 {
            var p = elements[i].parent
            while let q = p, elements[q].identifier.isEmpty, elements[q].label.isEmpty { p = elements[q].parent }
            if let q = p { elements[i].key += "<" + key(for: elements[q], parentKey: nil) }
        }
    }

    static func shows(_ e: Element) -> Bool {
        switch e.type {
        case .application, .window:
            return false
        case .cell:
            // An unlabelled cell only wraps its content; show the content.
            return !e.label.isEmpty || !e.identifier.isEmpty
        case .button, .link, .textField, .secureTextField, .searchField, .textView, .switch, .toggle,
             .slider, .stepper, .segmentedControl, .picker, .pickerWheel, .datePicker, .tab, .menuItem,
             .checkBox, .radioButton, .popUpButton, .menuButton, .pageIndicator, .incrementArrow,
             .decrementArrow, .map, .progressIndicator, .activityIndicator:
            return true
        case .navigationBar, .tabBar, .toolbar, .alert, .sheet, .dialog, .popover, .keyboard,
             .scrollView, .table, .collectionView, .webView:
            return true
        case .staticText, .image, .icon:
            return !e.label.isEmpty
        case .other, .group:
            if isKeyboardLike(e) { return false }
            return !e.identifier.isEmpty || (!e.label.isEmpty && e.childCount == 0)
        default:
            return !e.identifier.isEmpty
        }
    }

    static func key(for e: Element, parentKey: String?) -> String {
        let type = ElementTypes.name(e.type)
        if !e.identifier.isEmpty { return "\(type)#\(e.identifier)" }
        if !e.label.isEmpty { return "\(type)\"\(e.label)\"" }
        if !e.placeholder.isEmpty { return "\(type)?\(e.placeholder)" }
        return "\(parentKey ?? "")>\(type)"
    }
}

/// Gives elements short refs that stay the same from one read to the next while the element's
/// identity (type plus identifier or label, and for look-alikes the row they are in) stays on
/// screen. Elements that still look alike keep their refs only while none of them moves, appears
/// or goes; otherwise they all get new ones. So a number is never given to a different element: a
/// ref either still means what it meant or is refused as stale (and a wait counts it as gone).
@MainActor
final class RefTable {
    struct Summary {
        let line: String
        let frame: CGRect
        let key: String
    }

    private var nextRef = 1
    private(set) var generation = 0
    private var lastBundle = ""
    private var lastSignature = ""
    private var lastGroups: [String: [Int]] = [:]
    /// The frames of each look-alike group last time, in order.
    private var lastFrames: [String: [CGRect]] = [:]
    private var history: [(generation: Int, summaries: [Int: Summary])] = []

    func assign(_ screen: inout Screen) {
        var counts: [String: Int] = [:]
        for element in screen.elements { counts[element.key, default: 0] += 1 }
        let sameApp = screen.bundleId == lastBundle
        var ordinal: [String: Int] = [:]
        var groups: [String: [Int]] = [:]
        var frames: [String: [CGRect]] = [:]
        for element in screen.elements where counts[element.key, default: 0] > 1 { frames[element.key, default: []].append(element.frame) }
        for i in screen.elements.indices {
            let key = screen.elements[i].key
            let n = ordinal[key, default: 0]
            ordinal[key] = n + 1
            // A unique element keeps its ref wherever it goes. Look-alikes keep theirs only if
            // their number and every frame are as before; otherwise (a row deleted or moved) they
            // all get new refs, so an old ref can't hit a neighbour.
            let unchanged = counts[key, default: 0] == 1 || frames[key] == lastFrames[key]
            if sameApp, let old = lastGroups[key], old.count == counts[key], unchanged {
                screen.elements[i].ref = old[n]
            } else {
                screen.elements[i].ref = nextRef
                nextRef += 1
            }
            groups[key, default: []].append(screen.elements[i].ref)
        }
        lastGroups = groups
        lastFrames = frames

        let signature = screen.elements.map { Render.line($0, frames: true) + ($0.visible ? "" : " ~") }.joined(separator: "\n")
        if !sameApp || signature != lastSignature {
            generation += 1
            var summaries: [Int: Summary] = [:]
            for element in screen.elements {
                // What a later refusal says the ref was: never a label read through the share sheet's process.
                summaries[element.ref] = Summary(line: Render.named(element, frames: true), frame: element.frame, key: element.key)
            }
            history.append((generation, summaries))
            if history.count > 32 { history.removeFirst() }
        }
        lastBundle = screen.bundleId
        lastSignature = signature
        screen.signature = signature
        screen.generation = generation
    }

    /// How many elements shared a key in a given generation (look-alikes, when more than one).
    func count(key: String, generation: Int) -> Int {
        history.first { $0.generation == generation }?.summaries.values.filter { $0.key == key }.count ?? 0
    }

    /// The element a ref named in a given generation, or in the latest generation that had it.
    func summary(ref: Int, generation: Int? = nil) -> (generation: Int, summary: Summary)? {
        for entry in history.reversed() {
            if let generation, entry.generation != generation { continue }
            if let summary = entry.summaries[ref] { return (entry.generation, summary) }
        }
        return nil
    }
}

/// Text formats for agents: one line per element, refs first.
enum Render {
    static func clip(_ text: String, _ limit: Int = 80) -> String {
        var out = text.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: "\\n")
        if out.count > limit { out = String(out.prefix(limit)) + "…" }
        return out
    }

    static func rect(_ r: CGRect) -> String {
        "(\(Int(r.minX.rounded())),\(Int(r.minY.rounded())) \(Int(r.width.rounded()))×\(Int(r.height.rounded())))"
    }

    static func line(_ e: Element, frames: Bool, offscreenFlag: Bool = false) -> String {
        var s = "@e\(e.ref) [\(ElementTypes.name(e.type))]"
        if !e.label.isEmpty { s += " \"\(clip(e.label))\"" }
        if !e.identifier.isEmpty { s += " #\(e.identifier)" }
        let value = e.value
        if !value.isEmpty, value != e.label, value != e.placeholder { s += " =\"\(clip(value))\"" }
        if !e.placeholder.isEmpty, value.isEmpty || value == e.placeholder { s += " placeholder=\"\(clip(e.placeholder))\"" }
        if !e.enabled { s += " disabled" }
        if e.selected { s += " selected" }
        if e.focused { s += " focused" }
        if offscreenFlag, !e.visible { s += e.coveredBy.map { " covered-by-\($0)" } ?? " offscreen" }
        if frames { s += " " + rect(e.frame) }
        return s
    }

    /// An element as a message, a summary or a note names it, outside the snapshot itself: as
    /// `line` does, except one read through the share sheet's own process, which is named by its
    /// ref and type only (`@e15 [cell] (in the share sheet)`), since the sheet suggests people
    /// and their cells carry their names (owner, 2026-11-28; review M2, 2026-11-29). Frames
    /// carry nothing of them and stay.
    static func named(_ e: Element, frames: Bool) -> String {
        guard e.fromProcess else { return line(e, frames: frames) }
        return "@e\(e.ref) [\(ElementTypes.name(e.type))] (in the share sheet)" + (frames ? " " + rect(e.frame) : "")
    }

    static func header(_ screen: Screen, shown: Int, offscreen: Int) -> String {
        var parts = ["s\(screen.generation) \(screen.bundleId)"]
        parts.append("window \(rect(screen.window).dropFirst().dropLast())")
        parts.append("size class \(screen.horizontalSizeClass)/\(screen.verticalSizeClass)")
        var counts = "\(shown) shown"
        if offscreen > 0 { counts += ", \(offscreen) off-screen" }
        counts += ", \(screen.elements.count) total"
        parts.append(counts)
        parts.append("read \(screen.readMs) ms")
        if screen.truncated { parts.append("TRUNCATED") }
        switch screen.shareSheet?.source {
        case "process"?:
            if let sheet = screen.shareSheet, sheet.misplaced {
                parts.append("share sheet read through \(ShareSheetProcess.bundleId), but what it shows lies outside the sheet's frame \(rect(sheet.frame)): "
                    + "its frames can't be trusted, so nothing in it is touched")
            } else {
                parts.append("share sheet read through \(ShareSheetProcess.bundleId)")
            }
        case "none"?: parts.append("share sheet's contents not readable here (\(screen.shareSheet?.note ?? "its own process gave nothing")): nothing in it can be tapped by ref or label")
        default: break
        }
        return parts.joined(separator: " · ")
    }

    static func screen(_ screen: Screen, full: Bool, frames: Bool, maxLines: Int) -> String {
        var lines: [String] = []
        var offscreen: [Element] = []
        var shown = 0
        for element in screen.elements {
            if full {
                guard element.type != .application else { continue }
                shown += 1
                lines.append(String(repeating: "  ", count: max(element.depth - 1, 0)) + line(element, frames: frames, offscreenFlag: true))
            } else if element.shown {
                if element.visible {
                    shown += 1
                    lines.append(String(repeating: "  ", count: element.indent) + line(element, frames: frames))
                } else {
                    offscreen.append(element)
                }
            }
        }
        var out = [header(screen, shown: shown, offscreen: offscreen.count)]
        if lines.count > maxLines {
            out += lines.prefix(maxLines)
            out.append("… \(lines.count - maxLines) more lines (raise maxLines)")
        } else {
            out += lines
        }
        func summary(_ title: String, _ list: [Element]) {
            guard !list.isEmpty else { return }
            let named = list.filter { !$0.label.isEmpty || !$0.identifier.isEmpty }
            let sample = named.prefix(6).map { e in e.label.isEmpty ? "#\(e.identifier)" : "\"\(clip(e.label, 30))\"" }
            out.append("[\(title)] \(list.count): " + sample.joined(separator: ", ") + (named.count > 6 ? " …" : ""))
        }
        for cover in Set(offscreen.compactMap(\.coveredBy)).sorted() {
            summary("covered by \(cover)", offscreen.filter { $0.coveredBy == cover })
        }
        summary("off-screen", offscreen.filter { $0.coveredBy == nil })
        return out.joined(separator: "\n")
    }

    struct Diff {
        var text: String
        var added = 0
        var removed = 0
        var changed = 0
        var moved = 0
        var isEmpty: Bool { added + removed + changed + moved == 0 }
    }

    static func diff(_ before: Screen, _ after: Screen, frames: Bool) -> Diff {
        let old = before.shownVisible
        let new = after.shownVisible
        let oldByRef = Dictionary(old.map { ($0.ref, $0) }, uniquingKeysWith: { a, _ in a })
        let newRefs = Set(new.map(\.ref))
        var result = Diff(text: "")
        var lines: [String] = []
        var movedLines: [String] = []
        for element in new {
            guard let was = oldByRef[element.ref] else {
                result.added += 1
                lines.append("+ " + line(element, frames: frames))
                continue
            }
            var notes: [String] = []
            if was.label != element.label { notes.append("label was \"\(clip(was.label))\"") }
            if was.value != element.value { notes.append("value was \"\(clip(was.value))\"") }
            if was.enabled != element.enabled { notes.append(was.enabled ? "was enabled" : "was disabled") }
            if was.selected != element.selected { notes.append(was.selected ? "was selected" : "was not selected") }
            if was.focused != element.focused { notes.append(was.focused ? "had focus" : "had no focus") }
            if !notes.isEmpty {
                result.changed += 1
                lines.append("~ " + line(element, frames: frames) + " (" + notes.joined(separator: ", ") + ")")
            } else if rect(was.frame) != rect(element.frame) {
                result.moved += 1
                movedLines.append("> @e\(element.ref) moved \(rect(was.frame)) → \(rect(element.frame))")
            }
        }
        for element in old where !newRefs.contains(element.ref) {
            result.removed += 1
            lines.append("- " + line(element, frames: frames))
        }
        if movedLines.count <= 4 {
            lines += movedLines
        } else {
            lines.append("> \(movedLines.count) elements moved (scrolled or re-laid out)")
        }
        let head = "s\(before.generation) → s\(after.generation): \(result.changed) changed, \(result.added) added, \(result.removed) removed, \(result.moved) moved"
        result.text = ([head] + lines).joined(separator: "\n")
        return result
    }
}
