import RequestWindowCore
import SwiftUI

/// What the window shows; changed only on the main thread by the app.
@MainActor @Observable
final class Model {
    var board = Board()
    /// The animation held at one point (the replay's screenshots); nil runs it.
    var pinned: Double?
    var forceReduceMotion = false
    /// The most the requests and history take before they scroll: the screen's height less the
    /// title bar, header and footer (set from the screen when the panel is made).
    var maxContentHeight: CGFloat = 600
    /// The window's clock, moved on every poll.
    var now = Date()
    /// Seconds an ended request stays among the cards before it moves to the history.
    static let linger: TimeInterval = 12

    /// The (at most two) requests that ended in the last few seconds, kept in front while nothing else is asked.
    var recentlyEnded: [Request] {
        guard board.open.isEmpty else { return [] }
        return Array(board.history.filter { r in r.endedAt.map { now.timeIntervalSince($0) < Model.linger } ?? false }.prefix(2))
    }

    var earlier: [Request] {
        let shown = Set(recentlyEnded.map(\.id))
        return board.history.filter { !shown.contains($0.id) }
    }
}

struct RequestsView: View {
    let model: Model
    let hide: () -> Void
    let clear: () -> Void
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion

    var body: some View {
        let open = model.board.open
        let cards = open + model.recentlyEnded
        VStack(alignment: .leading, spacing: 12) {
            header(open: open.count)
            // The requests and the history scroll, so the panel never grows past the screen.
            ScrollView {
                content(cards: cards)
                    .padding(.trailing, 4)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: model.maxContentHeight)
            Divider()
            footer
        }
        .padding(16)
        .frame(width: 520)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    @ViewBuilder func content(cards: [Request]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if cards.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle").font(.title2).foregroundStyle(Color.muted)
                    Text("Nothing asked right now.").foregroundStyle(Color.muted)
                }
                .padding(.vertical, 8)
            } else {
                ForEach(cards) { request in
                    RequestCard(request: request, reduceMotion: model.forceReduceMotion || systemReduceMotion, pinned: model.pinned)
                }
            }
            if let note = model.board.note, model.now.timeIntervalSince(note.at) < 600 {
                Label { Text(verbatim: note.text) } icon: { Image(systemName: "info.circle") }
                    .font(.callout)
                    .foregroundStyle(Color.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !model.earlier.isEmpty {
                Divider()
                Text("Earlier").font(.headline)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(model.earlier.prefix(5)) { HistoryRow(request: $0) }
                }
            }
        }
    }

    var footer: some View {
            HStack {
                Text("Nothing to click here: DuoBridge checks each step by reading the device.")
                    .font(.caption)
                    .foregroundStyle(Color.muted)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if !model.board.history.isEmpty {
                    Button("Clear", action: clear).controlSize(.small)
                }
                Button("Hide", action: hide).controlSize(.small)
            }
    }

    @ViewBuilder func header(open: Int) -> some View {
        HStack(spacing: 8) {
            Image(systemName: open > 0 ? "hand.raised.fill" : "hand.raised")
                .font(.title2)
                .foregroundStyle(open > 0 ? Color.warning : Color.muted)
            Text(open > 0 ? (open == 1 ? "DuoBridge needs a hand" : "DuoBridge needs a hand: \(open) requests") : "DuoBridge requests")
                .font(.title3.weight(.semibold))
        }
        .accessibilityAddTraits(.isHeader)
    }
}

struct RequestCard: View {
    let request: Request
    let reduceMotion: Bool
    let pinned: Double?

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            StepPicture(figure: request.figure, reduceMotion: reduceMotion, pinned: request.phase.isOpen ? pinned : 1)
                .opacity(request.phase.isOpen ? 1 : 0.6)
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    Text("Request \(request.n)").font(.headline)
                    PhaseBadge(phase: request.phase)
                }
                if let device = request.device {
                    Label { Text(verbatim: "\(device.label) · \(device.model)") } icon: { Image(systemName: device.foldable ? "book.closed" : "iphone") }
                        .font(.callout)
                        .foregroundStyle(Color.muted)
                }
                Text(verbatim: request.text.isEmpty ? "(its words haven't arrived)" : request.text)
                    .font(.body)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                if let clarification = request.clarification, request.phase.isOpen {
                    // The words in the primary colour, the icon in the warning tone (contrast: docs/request-window.md).
                    Label { Text(verbatim: clarification).foregroundStyle(.primary) } icon: { Image(systemName: "exclamationmark.bubble.fill").foregroundStyle(Color.warning) }
                        .font(.callout.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                }
                if request.phase.isOpen {
                    channels
                } else if let outcome = request.outcome {
                    Text(verbatim: outcome)
                        .font(.callout)
                        .foregroundStyle(Color.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color(nsColor: .controlBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(request.phase.colour.opacity(request.phase.isOpen ? 0.7 : 0.4), lineWidth: request.phase.isOpen ? 2 : 1))
        .accessibilityElement(children: .combine)
    }

    /// Where the request went out, and how long it has waited.
    @ViewBuilder var channels: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let asked = request.askedAt {
                TimelineView(.periodic(from: asked, by: 1)) { t in
                    Label("Asked \(Self.elapsed(from: asked, to: t.date)) ago" + (request.timeoutS.map { ", waits up to \(Int($0)) s" } ?? ""), systemImage: "clock")
                }
            }
            if let banner = request.bannerLabel {
                Label(banner, systemImage: request.banner == "seen" || request.banner == "posted" ? "iphone.radiowaves.left.and.right" : "iphone.slash")
            } else if request.device?.simulator == false {
                Label("No banner on the phone yet", systemImage: "iphone")
            }
            if !request.quiet {
                Label("Mac notification sent", systemImage: "bell")
            }
        }
        .font(.caption)
        .foregroundStyle(Color.muted)
    }

    static func elapsed(from: Date, to: Date) -> String {
        let s = max(0, Int(to.timeIntervalSince(from)))
        return s < 60 ? "\(s) s" : "\(s / 60) min \(s % 60) s"
    }
}

struct PhaseBadge: View {
    let phase: Phase

    var body: some View {
        Label { Text(phase.label).foregroundStyle(.primary) } icon: { Image(systemName: phase.symbol).foregroundStyle(phase.colour) }
            .font(.caption.weight(.semibold))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(phase.colour.opacity(0.14)))
    }
}

struct HistoryRow: View {
    let request: Request

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: request.phase.symbol).foregroundStyle(request.phase.colour)
            Text("\(request.n)").font(.callout.monospacedDigit().weight(.semibold))
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: request.text.isEmpty ? "Request \(request.n)" : request.text).font(.callout).lineLimit(1)
                Text(verbatim: [request.device?.label, request.phase.label, request.outcome].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(Color.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            if let ended = request.endedAt {
                Text(ended, format: .dateTime.hour().minute()).font(.caption.monospacedDigit()).foregroundStyle(Color.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

extension Color {
    /// Orange that reaches 4:1 on white in light mode (the system orange is about 2.2:1); the
    /// system orange in dark mode.
    static let warning = adaptive(light: NSColor(srgbRed: 0.75, green: 0.36, blue: 0, alpha: 1), dark: .systemOrange)
    /// Yellow as a dark ochre in light mode (the system yellow is about 1.5:1 on white).
    static let partly = adaptive(light: NSColor(srgbRed: 0.58, green: 0.42, blue: 0, alpha: 1), dark: .systemYellow)

    /// Small secondary text: the system's secondary grey is about 3.9:1 on white; this is over 5:1
    /// on white and on the window's grey, and as light as the system's in dark mode.
    static let muted = adaptive(light: NSColor(white: 0.36, alpha: 1), dark: NSColor(white: 0.66, alpha: 1))

    static func adaptive(light: NSColor, dark: NSColor) -> Color {
        Color(nsColor: NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light })
    }
}

extension Phase {
    var colour: Color {
        switch self {
        case .asked: .warning
        case .onPhone: .blue
        case .done: .green
        case .partly: .partly
        case .blocked: .red
        case .timedOut: .red
        case .abandoned: .gray
        }
    }

    var symbol: String {
        switch self {
        case .asked: "hand.raised.fill"
        case .onPhone: "iphone.radiowaves.left.and.right"
        case .done: "checkmark.circle.fill"
        case .partly: "checkmark.circle.trianglebadge.exclamationmark"
        case .blocked: "xmark.octagon.fill"
        case .timedOut: "clock.badge.xmark"
        case .abandoned: "minus.circle"
        }
    }
}
