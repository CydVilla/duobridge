// Compile check only (scripts/e2e-xctest.sh): code in a module whose default isolation is
// MainActor. Only plain functions: an XCTestCase subclass doesn't compile in such a module (its
// inherited initialisers become main-actor), so UI test targets don't use that setting.
import XCTest

func everyCall(_ app: XCUIApplication) throws {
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
