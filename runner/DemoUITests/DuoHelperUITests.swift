import XCTest

/// The suite for DuoBridge's XCTest helper (`xctest/DuoBridgeXCTest.swift`), run by
/// `npm run e2e:xctest` on iPhone Duo simulators and on an iPhone without a hinge.
///
/// Each step is checked twice: by the helper (the hinge or orientation read back, and the app's
/// window) and here, by what the app itself shows: its window size from SwiftUI and the hinge
/// status UIKit gives it. The Duo's panels in points: outer 466×678, inner 951×669 held in
/// portrait and 669×951 upright.
@MainActor
final class DuoHelperUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        // The demo's own size label: the final word on a person's turn, and logged beside the
        // helper's readings while a person is asked.
        let app = app!
        Duo.appSize = {
            let label = app.staticTexts["window-size"]
            return app.state == .runningForeground && label.exists ? label.label : nil
        }
    }

    // MARK: - Folding

    func testFoldAndUnfold() throws {
        try start()
        let flat = try Duo.unfold(app)
        XCTAssertEqual(flat.angle, 180)
        XCTAssertEqual(flat.posture, .flat)
        expectApp(size: "951x669", hinge: "open", "unfolded")

        let folded = try Duo.fold(app)
        XCTAssertEqual(folded.angle, 0)
        XCTAssertEqual(Duo.posture, .folded)
        expectApp(size: "466x678", hinge: "closed", "folded")
    }

    /// Half-open from closed and from flat: some runtimes stop the first move of each short,
    /// which the helper corrects.
    func testHalfOpen() throws {
        // Exact angles (within 0.05°) need the helper to set the hinge; a hand can't, and under the
        // phone's logic nothing sets it. testAPersonAnswers covers half-open by hand.
        try XCTSkipIf(Duo.phoneLogic, "not-run: exact angles need the hinge set by the helper, which the phone's logic never does")
        try start()
        for (target, from) in [(100.0, "closed"), (45.0, "100°"), (150.0, "45°")] {
            let state = try Duo.setHinge(target, app)
            let angle = try XCTUnwrap(state.angle)
            XCTAssertEqual(angle, target, accuracy: 0.05, "\(target)° from \(from)")
            XCTAssertEqual(state.posture, .halfOpen)
            XCTAssertNotNil(state.window, "the window wasn't checked")
        }
        try Duo.unfold(app)
        let back = try Duo.setHinge(100, app)
        XCTAssertEqual(try XCTUnwrap(back.angle), 100, accuracy: 0.05, "100° from flat")
        expectApp(hinge: "partly-open", "100° from flat")
        try Duo.fold(app)
        expectApp(size: "466x678", hinge: "closed", "folded after half-open")
    }

    // MARK: - Rotating

    func testUprightAndBack() throws {
        try start()
        try Duo.unfold(app)
        let upright = try Duo.rotate(.upright, app)
        XCTAssertEqual(upright.orientation, .landscapeLeft)
        XCTAssertEqual(Duo.orientation, .landscapeLeft)
        expectApp(size: "669x951", "upright")

        try Duo.rotate(.landscapeRight, app)
        expectApp(size: "669x951", "upright the other way round")

        try Duo.rotate(.portrait, app)
        expectApp(size: "951x669", "back to portrait")
    }

    func testFoldingWhileUpright() throws {
        try start()
        try Duo.unfold(app)
        try Duo.rotate(.upright, app)
        expectApp(size: "669x951", "upright")
        try Duo.fold(app)
        expectApp(size: "678x466", hinge: "closed", "folded while upright: the cover turns landscape")
        try Duo.unfold(app)
        expectApp(size: "669x951", hinge: "open", "unfolded again, still upright")
        try Duo.setHinge(100, app)
        expectApp(hinge: "partly-open", "half-open while upright")
        try Duo.rotate(.portrait, app)
        try Duo.fold(app)
        expectApp(size: "466x678", hinge: "closed", "folded in portrait")
    }

    func testRepeatedCycles() throws {
        try start()
        for cycle in 1...5 {
            try Duo.unfold(app)
            expectApp(size: "951x669", "cycle \(cycle): unfolded")
            try Duo.setHinge(cycle.isMultiple(of: 2) ? 120 : 90, app)
            expectApp(hinge: "partly-open", "cycle \(cycle): half-open")
            try Duo.fold(app)
            expectApp(size: "466x678", "cycle \(cycle): folded")
        }
    }

    // MARK: - The app in front, just launched, or not in front

    /// Moving the hinge the moment `launch()` returns, folded and unfolded.
    func testRightAfterLaunch() throws {
        try requireDuo()
        try Duo.rotate(.portrait)
        try Duo.unfold()
        app.launch()
        try Duo.fold(app)
        expectApp(size: "466x678", "folded right after a launch on the inner display")

        app.terminate()
        app.launch()
        try Duo.unfold(app)
        expectApp(size: "951x669", "unfolded right after a launch on the outer display")
        try Duo.rotate(.upright, app)
        expectApp(size: "669x951", "upright right after that")
        try Duo.rotate(.portrait, app)
    }

    /// With no app in front (the home screen), the helper still reads the hinge back and says it
    /// checked no window; passed an app that isn't running, it refuses before moving anything;
    /// launched, the app is unfolded.
    func testWithTheAppNotInFront() throws {
        try start()
        app.terminate()

        let flat = try Duo.unfold()
        XCTAssertEqual(flat.angle, 180)
        XCTAssertNil(flat.window)
        XCTAssertTrue(flat.checks.contains("window not checked: no app passed"), flat.description)
        XCTAssertThrowsError(try Duo.setHinge(100, app)) { error in
            XCTAssertTrue(String(describing: error).contains("not in front"), String(describing: error))
        }
        XCTAssertEqual(Duo.hingeAngle, 180, "the hinge moved for an app that isn't in front")
        try Duo.rotate(.upright)
        XCTAssertEqual(Duo.orientation, .landscapeLeft)
        try Duo.rotate(.portrait)

        try Duo.unfold()
        app.launch()
        expectApp(size: "951x669", hinge: "open", "launched after unfolding at home")
        try Duo.fold(app)
    }

    // MARK: - Screenshots

    /// `XCUIScreen.main` is the outer display, which is dark while the Duo is open;
    /// `Duo.screenshot` captures the panel that shows the UI.
    func testScreenshotOfThePanelShowingTheUI() throws {
        try start()
        try expectScreenshot(width: 466, height: 678, "folded")
        try Duo.unfold(app)
        try expectScreenshot(width: 951, height: 669, "unfolded")
        try Duo.rotate(.upright, app)
        try expectScreenshot(width: 669, height: 951, "upright")
        try Duo.rotate(.portrait, app)
        try Duo.fold(app)
    }

    // MARK: - Real hardware: asking a person

    /// On a real Duo the helper asks a person. Nobody answers here, so after the timeout the test
    /// is skipped as blocked, never failed or passed, and the hinge hasn't moved.
    func testAskingAPersonWhoDoesntAnswerSkips() throws {
        try start()
        try Duo.unfold(app)
        setenv("DUOBRIDGE_HUMAN", "1", 1)
        setenv("DUOBRIDGE_HUMAN_TIMEOUT", "3", 1)
        defer {
            unsetenv("DUOBRIDGE_HUMAN")
            unsetenv("DUOBRIDGE_HUMAN_TIMEOUT")
        }
        do {
            try Duo.fold(app)
            XCTFail("folding didn't ask a person")
        } catch let skip as XCTSkip {
            let message = skip.message ?? ""
            XCTAssertTrue(message.contains("blocked: needs a person to fold the iPhone Duo closed"), message)
        }
        XCTAssertEqual(Duo.hingeAngle, 180, "the hinge moved without a person")
    }

    /// Run by `scripts/e2e-xctest.sh --person, or duobridge test run --person` with DUOBRIDGE_HUMAN=1, while the script plays the
    /// person: it watches for each DUOBRIDGE-HUMAN-REQUEST line and does it with DuoBridge's CLI.
    /// The turns a person makes with the open Duo, first and alone: upright, then back. From the
    /// usual open hold (flat, fold down the middle) that is two requests; from anything else, an
    /// unfold first. Run before the rest on a phone, since these are the steps least proven there.
    func testTurnsByAPerson() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["DUOBRIDGE_HUMAN"] == "1",
                          "only with DUOBRIDGE_HUMAN=1 and a host answering (duobridge test run --person)")
        try requireDuo()
        app.launch()
        XCTAssertTrue(app.staticTexts["window-size"].waitForExistence(timeout: 60))
        app.buttons["handsOffLink"].tap()
        XCTAssertTrue(app.staticTexts["handsOff"].waitForExistence(timeout: 10), "the hands-off screen didn't open")
        try Duo.unfold(app)
        expectApp(size: "951x669", "open flat")
        try Duo.rotate(.upright, app)
        expectApp(size: "669x951", "turned upright by a person")
        try Duo.rotate(.portrait, app)
        expectApp(size: "951x669", "turned back by a person")
    }

    func testAPersonAnswers() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["DUOBRIDGE_HUMAN"] == "1",
                          "only with DUOBRIDGE_HUMAN=1 and a host answering (scripts/e2e-xctest.sh --person, or duobridge test run --person)")
        try requireDuo()
        app.launch()
        XCTAssertTrue(app.staticTexts["window-size"].waitForExistence(timeout: 60))
        // A hand folding or turning the phone touches the screen: wait on a screen where nothing
        // responds to touch.
        app.buttons["handsOffLink"].tap()
        XCTAssertTrue(app.staticTexts["handsOff"].waitForExistence(timeout: 10), "the hands-off screen didn't open")
        try Duo.fold(app)
        expectApp(size: "466x678", "folded by a person")
        try Duo.unfold(app)
        expectApp(size: "951x669", "unfolded by a person")
        // A person can't hit 5° or 175° exactly: within 10° of closed or flat counts as that.
        let nearlyClosed = try Duo.setHinge(5, app)
        XCTAssertEqual(nearlyClosed.posture, .folded)
        expectApp(size: "466x678", "5° asked of a person: folded")
        let nearlyFlat = try Duo.setHinge(175, app)
        XCTAssertEqual(nearlyFlat.posture, .flat)
        expectApp(size: "951x669", "175° asked of a person: flat")
        let half = try Duo.setHinge(100, app)
        XCTAssertEqual(half.posture, .halfOpen)
        // The turns, unless the host says they didn't pass on their own (testTurnsByAPerson): then
        // they aren't asked again here (DUOBRIDGE_SKIP_TURNS carries why).
        if let why = ProcessInfo.processInfo.environment["DUOBRIDGE_SKIP_TURNS"], !why.isEmpty {
            XCTContext.runActivity(named: "not-run: the two turns, not asked again: \(why)") { _ in }
        } else {
            try Duo.unfold(app)
            try Duo.rotate(.upright, app)
            expectApp(size: "669x951", "turned upright by a person")
            try Duo.rotate(.portrait, app)
        }
        try Duo.fold(app)
    }

    // MARK: - No hinge

    func testNoHingeSaysSo() throws {
        try XCTSkipIf(Duo.isAvailable, "this device has a hinge")
        app.launch()
        XCTAssertNil(Duo.hingeAngle)
        XCTAssertNil(Duo.posture)
        XCTAssertThrowsError(try Duo.fold(app)) { error in
            XCTAssertTrue(String(describing: error).contains("no hinge"), String(describing: error))
        }
        XCTAssertThrowsError(try Duo.rotate(.upright, app))
        XCTAssertFalse(try Duo.screenshot(app).image.size == .zero)
        // One screen: the second signal the helper wants on a real device before it trusts a hinge.
        XCTAssertEqual(XCUIScreen.screens.count, 1)
    }

    // MARK: - Helpers

    func requireDuo() throws {
        try XCTSkipUnless(Duo.isAvailable, "not an iPhone Duo")
    }

    /// Every Duo test starts folded, in portrait, with the app in front.
    func start() throws {
        try requireDuo()
        app.launch()
        XCTAssertTrue(app.staticTexts["window-size"].waitForExistence(timeout: 60), "the app didn't start")
        try Duo.rotate(.portrait, app)
        try Duo.fold(app)
    }

    /// Waits for the app's own labels: its window size ("951x669") and UIKit's hinge status.
    func expectApp(size: String? = nil, hinge: String? = nil, _ step: String) {
        if let size {
            let label = app.staticTexts["window-size"]
            let ok = label.wait(for: \.label, toEqual: size, timeout: 15)
            // Both readings: the app's own and the frame XCTest reports.
            let frame = (try? app.windows.firstMatch.snapshot())?.frame
            XCTAssertTrue(ok, "\(step): the app says its window is \(label.label), not \(size); "
                + "XCTest reports its window as \(frame.map { "\(Int($0.width))x\(Int($0.height))" } ?? "unreadable")")
        }
        if let hinge {
            let label = app.staticTexts["hinge"]
            let ok = expectation(for: NSPredicate(format: "label BEGINSWITH %@", hinge + " "), evaluatedWith: label)
            let result = XCTWaiter().wait(for: [ok], timeout: 15)
            XCTAssertEqual(result, .completed, "\(step): UIKit gives the app the hinge as \(label.label), not \(hinge)")
        }
    }

    func expectScreenshot(width: CGFloat, height: CGFloat, _ step: String) throws {
        let image = try Duo.screenshot(app).image
        XCTAssertEqual(image.size.width, width, accuracy: 1, "\(step): screenshot width")
        XCTAssertEqual(image.size.height, height, accuracy: 1, "\(step): screenshot height")
        XCTAssertGreaterThan(brightness(image), 100, "\(step): the screenshot is dark")
        let attachment = XCTAttachment(image: image)
        attachment.name = step
        // Kept when the test passes too, so a test run of the demo shows its attachments.
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Mean brightness (0–255) of a 16×16 downsample. The demo app is mostly white; a dark panel is 0.
    func brightness(_ image: UIImage) -> Double {
        guard let cgImage = image.cgImage else { return 0 }
        let side = 16
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let drawn: Bool = pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8,
                                          bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        guard drawn else { return 0 }
        var sum = 0
        for index in stride(from: 0, to: pixels.count, by: 4) {
            sum += Int(pixels[index]) + Int(pixels[index + 1]) + Int(pixels[index + 2])
        }
        return Double(sum) / Double(side * side * 3)
    }
}
