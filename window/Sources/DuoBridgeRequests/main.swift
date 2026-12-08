import AppKit
import RequestWindowCore
import SwiftUI

// DuoBridge's request window (docs/request-window.md). It reads only the feed file DuoBridge
// writes when it asks a person for something, shows it, and sends nothing anywhere.
//
//   DuoBridge Requests --dir <folder with events.jsonl>   (DuoBridge opens it this way)
//     [--snapshots <folder>]   honour the replay's snapshot lines: a PNG of this window each
//     [--appearance light|dark] [--reduce-motion] [--stay]   (the replay's settings)

struct Options {
    var dir: URL
    var snapshots: URL?
    var appearance: String?
    var reduceMotion = false
    /// Never hide or quit by itself (the replay).
    var stay = false

    static func parse(_ args: [String]) -> Options {
        var o = Options(dir: FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/duobridge/request-window"))
        var i = 1
        func value() -> String? {
            i += 1
            return i < args.count ? args[i] : nil
        }
        while i < args.count {
            switch args[i] {
            case "--dir": if let v = value() { o.dir = URL(fileURLWithPath: v) }
            case "--snapshots": if let v = value() { o.snapshots = URL(fileURLWithPath: v) }
            case "--appearance": o.appearance = value()
            case "--reduce-motion": o.reduceMotion = true
            case "--stay": o.stay = true
            default: break
            }
            i += 1
        }
        return o
    }
}

@MainActor
final class Controller: NSObject, NSApplicationDelegate {
    let options = Options.parse(CommandLine.arguments)
    let model = Model()
    var panel: NSPanel!
    var reader: FeedReader!
    var statusItem: NSStatusItem?
    var timer: Timer?
    /// Lines read but not applied yet: the replay's snapshot waits for the window to draw.
    var queue: [String] = []
    var capturing = false
    var lastActivity = Date()
    var lastTick = Date.distantPast
    /// The panel's top-right corner, kept where it is as the panel grows and shrinks.
    var anchor: NSPoint?

    /// Requests older than this when the window opens belong to an earlier session.
    static let sessionWindow: TimeInterval = 30 * 60
    /// Hidden this long after the last request ended (unless --stay).
    static let hideAfter: TimeInterval = 15
    /// Quits after this long with nothing open, deleting the feed (DuoBridge opens it again when it asks).
    static let quitAfter: TimeInterval = 30 * 60

    var eventsURL: URL { options.dir.appendingPathComponent("events.jsonl") }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let a = options.appearance { NSApp.appearance = NSAppearance(named: a == "dark" ? .darkAqua : .aqua) }
        model.forceReduceMotion = options.reduceMotion
        if options.snapshots != nil { model.pinned = 0.55 }
        makePanel()
        makeStatusItem()
        reader = FeedReader(url: eventsURL)
        // What is in the feed now (the request that opened this window, or what a window that
        // crashed or was killed left) is taken aside, read once and deleted: nothing earlier stays
        // on disk, and DuoBridge's next line starts a new file, so none is lost.
        var startLines: [String] = []
        let aside = options.dir.appendingPathComponent("events.reading-\(getpid()).jsonl")
        if rename(eventsURL.path, aside.path) == 0 {
            startLines = FeedReader(url: aside).readNew()
            try? FileManager.default.removeItem(at: aside)
        }
        // And any a window killed in that moment left.
        for name in (try? FileManager.default.contentsOfDirectory(atPath: options.dir.path)) ?? [] where name.hasPrefix("events.reading-") {
            try? FileManager.default.removeItem(at: options.dir.appendingPathComponent(name))
        }
        // The session's earlier requests (the one that opened this window among them), without
        // coming forward for any already ended.
        let cutoff = Date().addingTimeInterval(-Self.sessionWindow)
        var raise = false
        for line in startLines {
            guard let e = Event.parse(line) else { continue }
            // From the replay's first snapshot on, lines wait their turn.
            if case .snapshot = e { queue.append(line); continue }
            if !queue.isEmpty { queue.append(line); continue }
            if let at = e.at, at < cutoff { continue }
            raise = model.board.apply(e) || raise
        }
        tick(force: true)
        // Opened by a request, or by hand: in front (with "Nothing asked right now" when nothing is);
        // not for a session's quiet requests alone.
        if raise || model.board.open.allSatisfy({ !$0.quiet }) { show() }
        timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in
            MainActor.assumeIsolated { self.poll() }
        }
        if !queue.isEmpty { drain() }
    }

    /// `open` on the running window (by hand, or DuoBridge's next request) shows it.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        lastActivity = Date()
        show()
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        // Nothing kept after the session: the feed goes with the window.
        try? FileManager.default.removeItem(at: eventsURL)
    }

    // MARK: The feed

    func poll() {
        queue += reader.readNew()
        drain()
        tick(force: false)
        if !options.stay { idle() }
    }

    func drain() {
        guard !capturing else { return }
        while !queue.isEmpty {
            let line = queue.removeFirst()
            guard let e = Event.parse(line) else { continue }
            if case .snapshot(let name, let progress) = e {
                guard let dir = options.snapshots else { continue }
                if let progress { model.pinned = progress }
                capture(name: name, into: dir)
                return
            }
            lastActivity = Date()
            model.now = Date()
            if model.board.apply(e) { show() }
        }
    }

    /// Ends requests whose process is gone or whose time ran out long ago (every 2 s).
    func tick(force: Bool) {
        let now = Date()
        model.now = now
        guard force || now.timeIntervalSince(lastTick) >= 2 else { return }
        lastTick = now
        model.board.tick(now: now) { pid in kill(pid, 0) == 0 || errno == EPERM }
    }

    func idle() {
        let open = !model.board.open.isEmpty
        let quiet = Date().timeIntervalSince(lastActivity)
        if !open, panel.isVisible, quiet > Self.hideAfter, model.recentlyEnded.isEmpty { panel.orderOut(nil) }
        if !open, quiet > Self.quitAfter { NSApp.terminate(nil) }
    }

    // MARK: The window

    func makePanel() {
        panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 520, height: 300),
                        styleMask: [.titled, .closable, .utilityWindow, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.title = "DuoBridge requests"
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        // A click on it never takes the keyboard from what the person (or an agent) is typing in.
        panel.becomesKeyOnlyIfNeeded = true
        model.maxContentHeight = max(240, (NSScreen.main?.visibleFrame.height ?? 800) - 190)
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let host = NSHostingController(rootView: RequestsView(model: model, hide: { [weak self] in self?.hide() }, clear: { [weak self] in self?.clear() }))
        host.sizingOptions = .preferredContentSize
        panel.contentViewController = host
        NotificationCenter.default.addObserver(forName: NSWindow.didResizeNotification, object: panel, queue: .main) { _ in
            MainActor.assumeIsolated { self.keepAnchor() }
        }
        NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: panel, queue: .main) { _ in
            MainActor.assumeIsolated { self.anchor = NSPoint(x: self.panel.frame.maxX, y: self.panel.frame.maxY) }
        }
    }

    func keepAnchor() {
        guard let anchor else { return }
        let f = panel.frame
        let origin = NSPoint(x: anchor.x - f.width, y: anchor.y - f.height)
        if origin != f.origin { panel.setFrameOrigin(origin) }
    }

    /// Comes forward without taking the keyboard from what the person is doing.
    func show() {
        if anchor == nil, let screen = NSScreen.main?.visibleFrame {
            anchor = NSPoint(x: screen.maxX - 24, y: screen.maxY - 24)
        }
        keepAnchor()
        panel.orderFrontRegardless()
    }

    func hide() { panel.orderOut(nil) }

    func clear() { model.board.clearHistory() }

    func makeStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = NSImage(systemSymbolName: "hand.raised", accessibilityDescription: "DuoBridge requests")
        let menu = NSMenu()
        menu.addItem(withTitle: "Show requests", action: #selector(showFromMenu), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Clear history", action: #selector(clearFromMenu), keyEquivalent: "").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = menu
        statusItem = item
    }

    /// Shown from the menu bar, it stays up its 15 s like after a request (it hid at the next poll before).
    @objc func showFromMenu() {
        lastActivity = Date()
        show()
    }
    @objc func clearFromMenu() { clear() }

    // MARK: The replay's snapshots

    /// A PNG of this window as it is drawn (its frame, title bar included), after it has laid out.
    func capture(name: String, into dir: URL) {
        capturing = true
        show()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
            MainActor.assumeIsolated {
                defer {
                    self.capturing = false
                    self.drain()
                }
                guard let view = self.panel.contentView?.superview ?? self.panel.contentView,
                      let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
                view.cacheDisplay(in: view.bounds, to: rep)
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let safe = name.replacingOccurrences(of: "/", with: "-")
                try? rep.representation(using: .png, properties: [:])?.write(to: dir.appendingPathComponent("\(safe).png"))
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = Controller()
app.delegate = controller
// Stopped from outside (kill, a logout), it ends as it does from its menu: the feed goes too.
signal(SIGTERM, SIG_IGN)
let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
terminate.setEventHandler { MainActor.assumeIsolated { NSApp.terminate(nil) } }
terminate.resume()
app.run()
