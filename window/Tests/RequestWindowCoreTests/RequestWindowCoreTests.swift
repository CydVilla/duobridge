import Foundation
import Testing
@testable import RequestWindowCore

// The lines as src/device/request-window.ts writes them.
private func line(_ o: [String: Any]) -> String {
    String(data: try! JSONSerialization.data(withJSONObject: o.merging(["v": 1, "at": 1_764_570_000_000, "pid": 4242]) { a, _ in a }), encoding: .utf8)!
}

private nonisolated(unsafe) let duo: [String: Any] = ["label": "duo", "foldable": true, "simulator": false]


@Suite struct Parsing {
    @Test func ask() throws {
        let e = try #require(Event.parse(line(["t": "ask", "id": "a1", "n": 3, "text": "Please fold the Duo fully closed", "kind": "fold", "device": duo, "timeoutS": 180])))
        guard case .ask(let a) = e else { Issue.record("not an ask"); return }
        #expect(a.n == 3 && a.kind == "fold" && a.pid == 4242 && a.timeoutS == 180 && !a.quiet)
        #expect(a.device == DeviceInfo(label: "duo", foldable: true, simulator: false))
        #expect(a.device?.model == "iPhone Duo")
        #expect(a.at == Date(timeIntervalSince1970: 1_764_570_000))
    }

    @Test func everyType() {
        #expect(Event.parse(line(["t": "reask", "id": "a", "n": 1, "text": "x"])) != nil)
        #expect(Event.parse(line(["t": "banner", "id": "a", "n": 1, "state": "seen"])) == .banner(id: "a", n: 1, at: Date(timeIntervalSince1970: 1_764_570_000), state: "seen"))
        #expect(Event.parse(line(["t": "done", "id": "a", "n": 1, "text": "folded at 0°", "state": "done"])) != nil)
        #expect(Event.parse(line(["t": "blocked", "id": "a", "n": 1, "text": "x", "timedOut": true])) != nil)
        #expect(Event.parse(line(["t": "info", "text": "If a Focus is on…"])) != nil)
    }

    @Test func badLinesAreDropped() {
        #expect(Event.parse("") == nil)
        #expect(Event.parse("ASK|1|Please fold") == nil)
        #expect(Event.parse("{\"t\":\"ask\",\"id\":\"a\"") == nil)
        #expect(Event.parse(line(["t": "ask", "n": 1, "text": "no id"])) == nil)
        #expect(Event.parse(line(["t": "something-new", "id": "a", "n": 1])) == nil)
    }

    @Test func unknownFieldsAreIgnored() {
        #expect(Event.parse(line(["t": "done", "id": "a", "n": 1, "text": "ok", "state": "done", "later": ["x": 1]])) != nil)
    }

    @Test func splitterKeepsAnUnfinishedLine() {
        var s = LineSplitter()
        #expect(s.feed(Data("{\"a\":1}\n{\"b\"".utf8)) == ["{\"a\":1}"])
        #expect(s.feed(Data(":2}\n\n".utf8)) == ["{\"b\":2}"])
    }

    @Test func readerFollowsAFileStartedAgain() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("rw-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: url) }
        let r = FeedReader(url: url)
        #expect(r.readNew().isEmpty)
        try Data("one\ntw".utf8).write(to: url)
        #expect(r.readNew() == ["one"])
        let h = try FileHandle(forWritingTo: url)
        try h.seekToEnd(); try h.write(contentsOf: Data("o\n".utf8)); try h.close()
        #expect(r.readNew() == ["two"])
        try Data("new\n".utf8).write(to: url)
        #expect(r.readNew() == ["new"])
    }
}

@Suite struct Steps {
    @Test func theKindComesOnlyFromDuoBridgesCode() {
        #expect(StepKind.resolve(kind: "lock") == .lock)
        #expect(StepKind.resolve(kind: "rotate-closed-wide") == .rotateClosedWide)
        #expect(StepKind.resolve(kind: "no-such-kind") == .other)
        #expect(StepKind.resolve(kind: nil) == .other)
    }

    // The hardware check's own free-text request, asked with no kind: never "Unlock it" (review #2).
    @Test func freeTextWithoutAKindIsThePlainPicture() {
        var b = Board()
        b.apply(.ask(.init(id: "h", n: 1, at: Date(), text: "Hands-free from here: please leave the phone on the desk, unlocked if you can")))
        let r = b.open[0]
        #expect(r.kind == .other)
        #expect(r.figure == .onThePhone(.phone))
        #expect(r.figure.caption == "Do this on the phone")
    }

    // posture hinge 45: the request's words carry the prompt's "(about 90°)" first; the angle
    // DuoBridge passes is the one drawn (review #1).
    @Test func theAngleAskedIsTheOneDrawn() {
        var b = Board()
        b.apply(.ask(.init(id: "a", n: 1, at: Date(), text: "Please open the Duo part way (about 90°) and hold it there. Aim for about 45°",
                           kind: "half-open", angle: 45, device: DeviceInfo(label: "duo", foldable: true, simulator: false))))
        #expect(b.open[0].figure == .hinge(from: 0, to: 45))
        #expect(b.open[0].figure.caption == "Open it to about 45°")
        var c = Board()
        c.apply(.ask(.init(id: "a", n: 1, at: Date(), text: "Please open the Duo part way (about 90°) and hold it there", kind: "half-open",
                           device: DeviceInfo(label: "duo", foldable: true, simulator: false))))
        #expect(c.open[0].figure == .hinge(from: 0, to: 90), "a plain half-open: about 90°")
    }

    @Test func pictures() {
        #expect(Figure.for(.fold, foldable: true, angle: nil) == .hinge(from: 180, to: 0))
        #expect(Figure.for(.unfold, foldable: true, angle: nil) == .hinge(from: 0, to: 180))
        #expect(Figure.for(.halfOpen, foldable: true, angle: nil) == .hinge(from: 0, to: 90))
        #expect(Figure.for(.halfOpen, foldable: true, angle: 75) == .hinge(from: 0, to: 75))
        #expect(Figure.for(.rotateUpright, foldable: true, angle: nil) == .turn(.duoOpen, toWide: false))
        #expect(Figure.for(.rotateBack, foldable: true, angle: nil) == .turn(.duoOpen, toWide: true))
        // A phone that doesn't fold: "upright" is wide, "back" is tall (PLAIN_TURNS).
        #expect(Figure.for(.rotateUpright, foldable: false, angle: nil) == .turn(.phone, toWide: true))
        #expect(Figure.for(.rotateBack, foldable: false, angle: nil) == .turn(.phone, toWide: false))
        #expect(Figure.for(.rotateClosedWide, foldable: true, angle: nil) == .turn(.duoClosed, toWide: true))
        #expect(Figure.for(.lock, foldable: true, angle: nil) == .lock(.duoClosed))
        #expect(Figure.for(.unlock, foldable: false, angle: nil) == .unlock(.phone))
        #expect(Figure.for(.allowNotifications, foldable: false, angle: nil) == .systemPrompt(.phone))
        #expect(Figure.for(.plugIn, foldable: true, angle: nil) == .cable(.duoClosed, pluggingIn: true))
        #expect(Figure.for(.unplug, foldable: true, angle: nil) == .cable(.duoClosed, pluggingIn: false))
        #expect(Figure.for(.other, foldable: true, angle: nil) == .onThePhone(.duoClosed))
        // A hinge on a phone without one: the plain picture.
        #expect(Figure.for(.fold, foldable: false, angle: nil) == .onThePhone(.phone))
    }

    @Test func captions() {
        #expect(Figure.hinge(from: 180, to: 0).caption == "Fold it closed")
        #expect(Figure.hinge(from: 0, to: 180).caption == "Open it flat")
        #expect(Figure.hinge(from: 0, to: 75).caption == "Open it to about 75°")
        #expect(Figure.turn(.duoOpen, toWide: false).caption == "Keep it flat, turn it tall")
        #expect(Figure.onThePhone(.phone).caption == "Do this on the phone")
    }
}

@Suite struct Clock {
    @Test func holdsMovesHolds() {
        #expect(Loop.progress(at: 0) == 0)
        #expect(Loop.progress(at: Loop.period * 0.1) == 0)
        let mid = Loop.progress(at: Loop.period * 0.45)
        #expect(mid > 0.4 && mid < 0.6)
        #expect(Loop.progress(at: Loop.period * 0.8) == 1)
        #expect(Loop.progress(at: Loop.period * 1.1) == 0, "it starts again")
        var last = 0.0
        for i in 0...100 {
            let p = Loop.progress(at: Loop.period * 0.72 * Double(i) / 100)
            #expect(p >= last)
            last = p
        }
    }
}

@Suite struct States {
    let at = Date(timeIntervalSince1970: 1_764_570_000)

    func ask(_ id: String, n: Int, kind: String = "fold", device: DeviceInfo? = DeviceInfo(label: "duo", foldable: true, simulator: false),
             pid: Int32 = 4242, timeoutS: Double = 180, quiet: Bool = false) -> Event {
        .ask(.init(id: id, n: n, at: at, pid: pid, text: "Please fold the Duo fully closed", kind: kind, device: device, timeoutS: timeoutS, quiet: quiet))
    }

    @Test func askBannerDone() {
        var b = Board()
        let raised1 = b.apply(ask("a", n: 1))
        #expect(raised1, "a new request brings the window forward")
        #expect(b.open.map(\.phase) == [.asked])
        b.apply(.banner(id: "a", n: 1, at: at, state: "posted"))
        #expect(b.open.first?.phase == .onPhone)
        #expect(b.open.first?.bannerLabel == "Banner sent to the phone")
        b.apply(.done(id: "a", n: 1, at: at, text: "folded at 0°, seen after 6 s", state: "done"))
        #expect(b.open.isEmpty)
        #expect(b.history.first?.phase == .done)
        #expect(b.history.first?.outcome == "folded at 0°, seen after 6 s")
    }

    @Test func duplicatesChangeNothing() {
        var b = Board()
        b.apply(ask("a", n: 1))
        let raised2 = b.apply(ask("a", n: 1))
        #expect(!raised2, "the same request read twice doesn't come forward again")
        b.apply(.done(id: "a", n: 1, at: at, text: "folded", state: "done"))
        b.apply(.done(id: "a", n: 1, at: at, text: "folded", state: "done"))
        b.apply(.blocked(id: "a", n: 1, at: at, text: "late", timedOut: true))
        #expect(b.order == ["a"])
        #expect(b.history.first?.phase == .done, "the first ending wins")
        let raised3 = b.apply(ask("a", n: 1))
        #expect(!raised3, "an ask read again after its end doesn't open it")
        #expect(b.history.first?.phase == .done)
    }

    @Test func outOfOrder() {
        var b = Board()
        b.apply(.banner(id: "a", n: 2, at: at, state: "seen"))
        b.apply(.blocked(id: "a", n: 2, at: at, text: "not seen within 90 s", timedOut: true))
        let raised4 = b.apply(ask("a", n: 2))
        #expect(!raised4, "a request already ended doesn't come forward")
        let r = try! #require(b.history.first)
        #expect(r.phase == .timedOut && r.text == "Please fold the Duo fully closed" && r.banner == "seen")
        #expect(r.figure == .hinge(from: 180, to: 0))
    }

    @Test func bannerSeenIsKept() {
        var b = Board()
        b.apply(ask("a", n: 1))
        b.apply(.banner(id: "a", n: 1, at: at, state: "seen"))
        b.apply(.banner(id: "a", n: 1, at: at, state: "posted"))
        #expect(b.open.first?.banner == "seen")
        var c = Board()
        c.apply(ask("a", n: 1))
        c.apply(.banner(id: "a", n: 1, at: at, state: "unconfirmed"))
        #expect(c.open.first?.phase == .asked, "an unconfirmed banner isn't counted as on the phone")
    }

    @Test func clarification() {
        var b = Board()
        b.apply(ask("a", n: 1, kind: "rotate-back"))
        let raised5 = b.apply(.reask(id: "a", n: 1, at: at, text: "Turned, but the Duo is at 120°, not flat"))
        #expect(raised5)
        let raised6 = b.apply(.reask(id: "a", n: 1, at: at, text: "Turned, but the Duo is at 120°, not flat"))
        #expect(!raised6, "the same words twice")
        #expect(b.open.first?.clarification == "Turned, but the Duo is at 120°, not flat")
    }

    @Test func quietRequestsDontComeForward() {
        var b = Board()
        let raised7 = b.apply(ask("q", n: 1, quiet: true))
        #expect(!raised7)
        #expect(b.open.count == 1)
    }

    @Test func twoDevicesAtOnce() {
        var b = Board()
        // Two processes (the MCP server and a test run), each numbering from 1.
        let raised8 = b.apply(ask("p1-1", n: 1))
        #expect(raised8)
        let raised9 = b.apply(ask("p2-1", n: 1, kind: "rotate-upright", device: DeviceInfo(label: "phone-2", foldable: false, simulator: false), pid: 5151))
        #expect(raised9)
        #expect(b.open.count == 2)
        #expect(b.open.map(\.figure) == [.hinge(from: 180, to: 0), .turn(.phone, toWide: true)])
        b.apply(.done(id: "p2-1", n: 1, at: at, text: "turned", state: "done"))
        #expect(b.open.map(\.id) == ["p1-1"])
        #expect(b.history.map(\.id) == ["p2-1"])
        b.apply(.done(id: "p1-1", n: 1, at: at, text: "opened (inner screen active)", state: "opened-only"))
        #expect(b.history.map(\.phase) == [.done, .partly], "the newest first")
    }

    @Test func theWindowsOwnChecks() {
        var b = Board()
        b.apply(ask("gone", n: 1, pid: 1))
        b.apply(ask("late", n: 2, pid: 2, timeoutS: 90))
        b.apply(ask("fine", n: 3, pid: 3))
        b.tick(now: at.addingTimeInterval(160), alive: { $0 != 1 })
        #expect(b.requests["gone"]?.phase == .abandoned)
        #expect(b.requests["late"]?.phase == .timedOut)
        #expect(b.requests["fine"]?.phase == .asked)
        // DuoBridge's own word, arriving after the window's guess, replaces it.
        b.apply(.blocked(id: "late", n: 2, at: at, text: "not seen within 90 s", timedOut: true))
        #expect(b.requests["late"]?.outcome == "not seen within 90 s")
    }

    @Test func historyIsBounded() {
        var b = Board()
        b.limit = 5
        b.apply(ask("open", n: 0))
        for i in 1...10 {
            b.apply(ask("r\(i)", n: i))
            b.apply(.done(id: "r\(i)", n: i, at: at, text: "ok", state: "done"))
        }
        #expect(b.order.count == 5)
        #expect(b.open.map(\.id) == ["open"], "an open request is never dropped")
        #expect(b.history.first?.id == "r10")
        b.clearHistory()
        #expect(b.order == ["open"])
    }
}
