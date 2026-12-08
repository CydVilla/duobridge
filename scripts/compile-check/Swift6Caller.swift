// Compile check only (scripts/e2e-xctest.sh): the usual UI test target, Swift 6 with nonisolated
// default isolation and test classes marked @MainActor.
import XCTest

@MainActor
final class Swift6Caller: XCTestCase {
    var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
    }

    func testEveryCall() throws {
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

    func testFromAnAsyncTest() async throws {
        try Duo.unfold(app)
    }
}
