import CoreLocation
import SwiftUI
import UIKit

/// DuoBridge's one demo app, for the runner's tests (a button that changes a label, a text field,
/// an alert, a system alert from the location prompt, a delayed label, a long list and a pushed
/// screen) and for the XCTest helper's UI tests (its window size, plainly, and the hinge as UIKit
/// gives it to the app), so posture changes show up in snapshots and in the tests.
@main
struct DemoApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}

/// The window's size and the hinge as UIKit gives them, shared by every screen that shows them.
@Observable
final class Readings {
    var window = CGSize.zero
    var hinge = "no hinge"
}

struct RootView: View {
    @State private var readings = Readings()

    var body: some View {
        NavigationStack {
            HomeView(readings: readings)
        }
        .background {
            GeometryReader { proxy in
                Color.clear
                    .onAppear { readings.window = proxy.size }
                    .onChange(of: proxy.size) { _, size in readings.window = size }
            }
            .ignoresSafeArea()
        }
        .background {
            if #available(iOS 27.1, *) { HingeObserver(text: Bindable(readings).hinge) }
        }
    }
}

/// The two readings the XCTest helper's UI tests wait for: the window's size ("951x669") and the hinge.
struct ReadingsRow: View {
    let readings: Readings

    var body: some View {
        HStack {
            Text(verbatim: "\(Int(readings.window.width.rounded()))x\(Int(readings.window.height.rounded()))")
                .accessibilityIdentifier("window-size")
            Text(verbatim: readings.hinge)
                .accessibilityIdentifier("hinge")
        }
        .font(.caption.monospacedDigit())
    }
}

/// Reports UIKit's view of the hinge (iOS 27.1+): "closed 0.0", "partly-open 100.0", "open 180.0".
@available(iOS 27.1, *)
struct HingeObserver: UIViewRepresentable {
    @Binding var text: String

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        let text = $text
        view.addInteraction(UIHingeInteraction { _, update in
            guard let hinge = update.hinge else {
                text.wrappedValue = "no hinge"
                return
            }
            let status = switch hinge.status {
            case .closed: "closed"
            case .partiallyOpen: "partly-open"
            case .fullyOpen: "open"
            default: "unknown"
            }
            text.wrappedValue = "\(status) \(String(format: "%.1f", hinge.angle * 180 / .pi))"
        })
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}

struct HomeView: View {
    let readings: Readings
    private var window: CGSize { readings.window }
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var count = 0
    @State private var name = ""
    @State private var password = ""
    @FocusState private var nameFocused: Bool
    @State private var showAlert = false
    @State private var alertResult = "none"
    @State private var location = LocationAsker()
    @State private var delayedShown = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(verbatim: "Window \(Int(window.width.rounded()))×\(Int(window.height.rounded())) pt, \(horizontalSizeClass == .regular ? "regular" : "compact") width")
                    .accessibilityIdentifier("windowSize")
                // The same two readings, plainly, for the XCTest helper's UI tests.
                ReadingsRow(readings: readings)
                Text(verbatim: "Count: \(count)")
                    .accessibilityIdentifier("countLabel")
                Button("Add one") { count += 1 }
                    .accessibilityIdentifier("addButton")
                TextField("Name", text: $name)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.done)
                    .focused($nameFocused)
                    .onSubmit { nameFocused = false }
                    .accessibilityIdentifier("nameField")
                Text(verbatim: name.isEmpty ? "Hello, nobody" : "Hello, \(name)")
                    .accessibilityIdentifier("greeting")
                // A secure field: what's typed here must never reach a run's files.
                SecureField("Password", text: $password)
                    .textFieldStyle(.roundedBorder)
                    // Not a sign-in password: iOS may otherwise offer to save it on the next screen.
                    .textContentType(.oneTimeCode)
                    .accessibilityIdentifier("passwordField")
                Text(verbatim: "Password: \(password.count) characters")
                    .accessibilityIdentifier("passwordLength")
                Button("Show alert") { showAlert = true }
                    .accessibilityIdentifier("alertButton")
                Text(verbatim: "Alert: \(alertResult)")
                    .accessibilityIdentifier("alertResult")
                Button("Ask for location") { location.ask() }
                    .accessibilityIdentifier("locationButton")
                Text(verbatim: "Location: \(location.status)")
                    .accessibilityIdentifier("locationResult")
                Button("Show in 2 s") {
                    delayedShown = false
                    Task {
                        try? await Task.sleep(for: .seconds(2))
                        delayedShown = true
                    }
                }
                .accessibilityIdentifier("delayedButton")
                if delayedShown {
                    Text(verbatim: "Ready")
                        .accessibilityIdentifier("delayedLabel")
                }
                NavigationLink("Open list") { ListScreen() }
                    .accessibilityIdentifier("listLink")
                NavigationLink("Open details") { DetailScreen() }
                    .accessibilityIdentifier("detailsLink")
                // The crash button is a screen away: a hand folding or turning the phone touches
                // the screen, and once it ended a run by landing on it.
                NavigationLink("Faults") { FaultsScreen() }
                    .accessibilityIdentifier("faultsLink")
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .navigationTitle("DuoBridge Demo")
        .toolbar {
            // For a person's physical steps: a screen with nothing that responds to touch.
            ToolbarItem(placement: .topBarTrailing) {
                NavigationLink("Hands off") { HandsOffScreen(readings: readings) }
                    .accessibilityIdentifier("handsOffLink")
            }
        }
        .alert("Delete everything?", isPresented: $showAlert) {
            Button("Delete", role: .destructive) { alertResult = "deleted" }
            Button("Cancel", role: .cancel) { alertResult = "cancelled" }
        } message: {
            Text(verbatim: "This is only a demo.")
        }
    }
}

/// Shown while a person folds or turns the phone: the readings and nothing tappable, not even Back.
struct HandsOffScreen: View {
    let readings: Readings

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ReadingsRow(readings: readings)
            Text(verbatim: "Hands off: nothing here responds to touch.")
                .accessibilityIdentifier("handsOff")
            Spacer()
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .navigationBarBackButtonHidden(true)
        .navigationTitle("Hands off")
    }
}

/// Ends the app on purpose, so crash-report collection has something to find.
struct FaultsScreen: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Button("Crash the app", role: .destructive) { fatalError("DuoBridge demo: crash requested") }
                .accessibilityIdentifier("crashButton")
            Spacer()
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .navigationTitle("Faults")
    }
}

struct ListScreen: View {
    @State private var selected = "none"

    var body: some View {
        List {
            ForEach(1...60, id: \.self) { n in
                Button("Row \(n)") { selected = "Row \(n)" }
                    .accessibilityIdentifier("row-\(n)")
            }
        }
        // Pinned above the list, so the selection stays on screen while the list scrolls.
        .safeAreaInset(edge: .top) {
            Text(verbatim: "Selected: \(selected)")
                .accessibilityIdentifier("selectedRow")
                .frame(maxWidth: .infinity)
                .padding(8)
                .background(.bar)
        }
        .navigationTitle("List")
    }
}

struct DetailScreen: View {
    /// Rows whose Remove buttons look alike, for checking that a ref never moves to a neighbour.
    @State private var fruits = ["Apple", "Pear", "Plum"]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: "Pushed screen")
                .accessibilityIdentifier("detailText")
            ForEach(fruits, id: \.self) { fruit in
                HStack {
                    Text(verbatim: fruit)
                    Button("Remove") { fruits.removeAll { $0 == fruit } }
                }
            }
            // Simulators only: on a phone this form would offer to save into the person's own passwords.
            #if targetEnvironment(simulator)
            NavigationLink("Sign in") { SignInScreen() }
                .accessibilityIdentifier("signInLink")
            // The system's share sheet, for checking where taps inside it land (2026-11-28: on a
            // phone a tap by ref in its app row landed on the people row above). Simulators only:
            // on a phone the sheet shows the person's own contacts.
            ShareLink("Share a link", item: URL(string: "https://example.com/duobridge-demo")!)
                .accessibilityIdentifier("shareLink")
            #endif
        }
        .padding()
        .navigationTitle("Details")
    }
}

/// An ordinary sign-in form, for one simulator check only: once it is left, iOS may offer to save
/// the password in a sheet over the app, through which DuoBridge must not act. Not reachable in a
/// phone build (the link above is for simulators only).
struct SignInScreen: View {
    @State private var user = ""
    @State private var password = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextField("User name", text: $user)
                .textFieldStyle(.roundedBorder)
                .textContentType(.username)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .accessibilityIdentifier("signInName")
            SecureField("Password", text: $password)
                .textFieldStyle(.roundedBorder)
                .textContentType(.password)
                .accessibilityIdentifier("signInPassword")
            NavigationLink("Sign in") { SignedInScreen() }
                .accessibilityIdentifier("signInButton")
        }
        .padding()
        .navigationTitle("Sign in")
    }
}

struct SignedInScreen: View {
    @State private var taps = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button("Tap me") { taps += 1 }
                .accessibilityIdentifier("signedInButton")
            Text(verbatim: "Taps: \(taps)")
                .accessibilityIdentifier("signedInTaps")
        }
        .padding()
        .navigationTitle("Signed in")
    }
}

/// Asks for location access, which shows a system alert the first time.
@Observable
final class LocationAsker: NSObject, CLLocationManagerDelegate {
    var status = "not asked"
    @ObservationIgnored private let manager = CLLocationManager()

    override init() {
        super.init()
        manager.delegate = self
    }

    func ask() {
        manager.requestWhenInUseAuthorization()
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let name = switch manager.authorizationStatus {
        case .notDetermined: "not asked"
        case .denied: "denied"
        case .restricted: "restricted"
        case .authorizedWhenInUse: "while using"
        case .authorizedAlways: "always"
        @unknown default: "unknown"
        }
        Task { @MainActor in self.status = name }
    }
}
