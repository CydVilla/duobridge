import Foundation

/// The physical step asked, as DuoBridge's code names it (await-human's actions, and the closed
/// Duo's turns from a test run).
public enum StepKind: String, CaseIterable, Sendable {
    case fold, unfold, halfOpen = "half-open", rotateUpright = "rotate-upright", rotateBack = "rotate-back"
    case rotateClosedWide = "rotate-closed-wide", rotateClosedTall = "rotate-closed-tall"
    case lock, unlock, allowNotifications = "allow-notifications", plugIn = "plug-in", unplug, other

    /// The kind DuoBridge's code passed; without one (a caller that passes none, such as the
    /// hardware check's own requests) or an unknown one, the plain "do this on the phone". The
    /// words are never read for it: free text can say "unlocked" without asking to unlock.
    public static func resolve(kind: String?) -> StepKind {
        kind.flatMap(StepKind.init(rawValue:)) ?? .other
    }
}

/// What the device in the picture is.
public enum Body: Equatable, Sendable {
    /// The open Duo: two panels side by side, the fold between them.
    case duoOpen
    /// The closed Duo: its cover screen.
    case duoClosed
    /// An iPhone that doesn't fold.
    case phone
}

/// The picture for a step: what moves, from where to where. Drawn by code (window/Sources/DuoBridgeRequests/Figures.swift).
public enum Figure: Equatable, Sendable {
    /// The Duo's hinge from one angle to another (180 flat, 0 closed).
    case hinge(from: Double, to: Double)
    /// The whole device turned a quarter turn: from tall to wide, or wide to tall.
    case turn(Body, toWide: Bool)
    case lock(Body)
    case unlock(Body)
    /// A system prompt on the screen, its Allow button tapped.
    case systemPrompt(Body)
    case cable(Body, pluggingIn: Bool)
    /// Anything else: "do this on the phone".
    case onThePhone(Body)

    public static func `for`(_ kind: StepKind, foldable: Bool, angle: Double?) -> Figure {
        let idle: Body = foldable ? .duoClosed : .phone
        switch kind {
        case .fold: return foldable ? .hinge(from: 180, to: 0) : .onThePhone(.phone)
        case .unfold: return foldable ? .hinge(from: 0, to: 180) : .onThePhone(.phone)
        case .halfOpen: return foldable ? .hinge(from: 0, to: min(max(angle ?? 90, 10), 170)) : .onThePhone(.phone)
        // The open Duo upright is tall; a phone that doesn't fold "upright" is turned wide (PLAIN_TURNS).
        case .rotateUpright: return foldable ? .turn(.duoOpen, toWide: false) : .turn(.phone, toWide: true)
        case .rotateBack: return foldable ? .turn(.duoOpen, toWide: true) : .turn(.phone, toWide: false)
        case .rotateClosedWide: return .turn(foldable ? .duoClosed : .phone, toWide: true)
        case .rotateClosedTall: return .turn(foldable ? .duoClosed : .phone, toWide: false)
        case .lock: return .lock(idle)
        case .unlock: return .unlock(idle)
        case .allowNotifications: return .systemPrompt(idle)
        case .plugIn: return .cable(idle, pluggingIn: true)
        case .unplug: return .cable(idle, pluggingIn: false)
        case .other: return .onThePhone(idle)
        }
    }

    /// The picture's label: a few words of what to do.
    public var caption: String {
        switch self {
        case .hinge(_, let to) where to <= 0: "Fold it closed"
        case .hinge(_, let to) where to >= 180: "Open it flat"
        case .hinge(_, let to): "Open it to about \(Int(to.rounded()))°"
        case .turn(.duoOpen, let toWide): toWide ? "Keep it flat, turn it wide" : "Keep it flat, turn it tall"
        case .turn(.duoClosed, let toWide): toWide ? "Keep it closed, turn it wide" : "Keep it closed, turn it tall"
        case .turn(_, let toWide): toWide ? "Turn it wide" : "Turn it tall"
        case .lock: "Press the side button to lock"
        case .unlock: "Unlock it"
        case .systemPrompt: "Tap Allow on the prompt"
        case .cable(_, let into): into ? "Plug in the USB cable" : "Unplug the USB cable"
        case .onThePhone: "Do this on the phone"
        }
    }
}
