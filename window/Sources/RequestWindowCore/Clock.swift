import Foundation

/// The animation's loop: hold the start, move (eased), hold the end, start again.
public enum Loop {
    public static let period: Double = 3.6
    static let holdStart = 0.18
    static let moveEnd = 0.72

    /// The step's progress, 0 (where the device is) to 1 (where it should be), at a time in seconds.
    public static func progress(at seconds: Double) -> Double {
        let phase = seconds.truncatingRemainder(dividingBy: period) / period
        let t = phase < 0 ? phase + 1 : phase
        if t <= holdStart { return 0 }
        if t >= moveEnd { return 1 }
        return ease((t - holdStart) / (moveEnd - holdStart))
    }

    /// Ease in and out.
    public static func ease(_ x: Double) -> Double {
        let c = min(max(x, 0), 1)
        return c * c * (3 - 2 * c)
    }

    /// A value between two others at a progress.
    public static func mix(_ a: Double, _ b: Double, _ p: Double) -> Double { a + (b - a) * p }
}
