// Compile check only (scripts/e2e-xctest.sh): a Swift 5 UI test that isn't marked @MainActor.
import XCTest

final class Swift5Caller: XCTestCase {
    func testEveryCall() throws {
        let app = XCUIApplication()
        _ = Duo.isAvailable
        _ = Duo.hingeAngle
        _ = Duo.posture
        _ = Duo.orientation
        try Duo.fold(app)
        try Duo.unfold()
        try Duo.setHinge(100, app)
        try Duo.rotate(.upright, app)
        let state = try Duo.rotate(.portrait)
        print(state, state.posture == .flat)
        _ = try Duo.screenshot(app)
    }

    // Swift 5 compiles this and runs it off the main thread; the helper then throws (it checks).
    func testFromAnAsyncTest() async throws {
        try Duo.unfold()
    }
}
