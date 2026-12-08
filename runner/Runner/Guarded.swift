import Foundation

/// Sheets and alerts that would change the person's passwords, account or money if anything but
/// their dismissing button were tapped: "Save Password?", a purchase, an Apple Account sign-in.
/// On a phone only the dismissing button of one of these may be tapped (`Driver.guardsMoney`).
///
/// Recognised by their words, in English, as a best effort: no identifier or structure tells them
/// apart from an app's own sheet. The "Save Password?" sheet as read on a simulator
/// (2026-11-17) carries no identifier on itself or its buttons, and its layout (a sheet with two
/// scroll views, texts above, two buttons below) is an ordinary sheet's. One in another language
/// isn't recognised; docs/devices.md says so, and the skill tells agents to dismiss such sheets.
enum Guarded {
    private static let passwords = ["password", "passwords", "passkey", "passkeys", "keychain"]
    private static let money = ["buy", "purchase", "subscribe", "subscription", "pay"]
    private static let moneyPhrases = ["confirm with side button", "double-click to pay", "double click to pay", "apple pay", "in-app purchase"]
    private static let accountPhrases = ["apple account", "apple id", "icloud", "sign in", "sign-in"]
    /// Buttons that close one without changing anything. Not "Never" or "Never for This Website":
    /// on "Save Password?" they add the site to the person's never-save list. Not "Don't Save"
    /// either, which some prompts keep as a choice.
    private static let dismissing: Set<String> = ["not now", "cancel", "close", "don't allow", "don’t allow", "no thanks", "later"]

    /// What it would change ("the person's passwords", …), or nil when it isn't one of these.
    static func what(title: String, texts: [String], buttons: [String]) -> String? {
        let all = ([title] + texts + buttons).joined(separator: " ").lowercased()
        let words = Set(all.split { !$0.isLetter && $0 != "-" }.map(String.init))
        if !words.isDisjoint(with: passwords) { return "the person's passwords" }
        if !words.isDisjoint(with: money) || moneyPhrases.contains(where: all.contains) { return "the person's money" }
        if accountPhrases.contains(where: all.contains) { return "the person's account" }
        return nil
    }

    static func dismisses(_ label: String) -> Bool {
        dismissing.contains(label.lowercased().trimmingCharacters(in: .whitespaces))
    }

    static func refusal(_ line: String, _ guarded: String) -> RunnerError {
        RunnerError(403, "not-allowed", "\(line) would change \(guarded) if anything but its dismissing button were tapped; "
            + "on a phone DuoBridge only dismisses it (Not Now, Cancel). Dismiss it, or leave it to the person.")
    }
}
