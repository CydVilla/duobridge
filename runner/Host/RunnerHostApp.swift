import SwiftUI

/// The UI test bundle's host app. It does nothing on its own; the runner is the test bundle.
@main
struct RunnerHostApp: App {
    var body: some Scene {
        WindowGroup {
            Text(verbatim: "DuoBridge runner host")
                .padding()
        }
    }
}
