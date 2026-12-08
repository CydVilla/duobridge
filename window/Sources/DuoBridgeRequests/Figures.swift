import RequestWindowCore
import SwiftUI

/// The step's picture, drawn by code (shapes only): the device as it is at `progress` (0 where it
/// starts, 1 where it should end up). Colours come from the system, so it reads in light and dark.
struct FigureCanvas: View {
    let figure: Figure
    let progress: Double
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        Canvas { context, size in
            Drawing(figure: figure, p: progress, dark: scheme == .dark).draw(in: &context, size: size)
        }
        .accessibilityHidden(true)
    }
}

/// The picture: animated, or (Reduce Motion) a still of where it starts, an arrow, and where it ends.
struct StepPicture: View {
    let figure: Figure
    let reduceMotion: Bool
    let pinned: Double?

    var body: some View {
        VStack(spacing: 6) {
            Group {
                if reduceMotion {
                    HStack(spacing: 0) {
                        Self.small(FigureCanvas(figure: figure, progress: 0).opacity(0.55), scale: 0.5)
                        Image(systemName: "arrow.right").font(.title3.weight(.bold)).foregroundStyle(Color.warning)
                        Self.small(FigureCanvas(figure: figure, progress: 1), scale: 0.64)
                    }
                } else if let pinned {
                    FigureCanvas(figure: figure, progress: pinned)
                } else {
                    TimelineView(.animation) { timeline in
                        FigureCanvas(figure: figure, progress: Loop.progress(at: timeline.date.timeIntervalSinceReferenceDate))
                    }
                }
            }
            .frame(width: reduceMotion ? 240 : 190, height: 136)
            Text(figure.caption)
                .font(.callout.weight(.semibold))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(width: reduceMotion ? 244 : 196)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(figure.caption)
    }

    /// A drawing made at full size, shown smaller (so nothing in it is cut off).
    static func small(_ view: some View, scale: CGFloat) -> some View {
        view.frame(width: 190, height: 136).scaleEffect(scale).frame(width: 190 * scale, height: 136 * scale)
    }
}

/// The shapes for each figure. Sizes are in points of a 190×136 box, centred.
private struct Drawing {
    let figure: Figure
    let p: Double
    let dark: Bool

    var frame: Color { dark ? Color(white: 0.82) : Color(white: 0.22) }
    var screen: Color { dark ? Color(red: 0.22, green: 0.45, blue: 0.75) : Color(red: 0.62, green: 0.80, blue: 0.98) }
    var screenOff: Color { dark ? Color(white: 0.12) : Color(white: 0.30) }
    var back: Color { dark ? Color(white: 0.45) : Color(white: 0.62) }
    /// Arrows and taps: the warning tone (light mode's darker orange, 4:1 on white).
    var arrow: Color { dark ? .orange : Color(red: 0.75, green: 0.36, blue: 0) }
    var ink: Color { dark ? .white : .black }

    func draw(in c: inout GraphicsContext, size: CGSize) {
        let centre = CGPoint(x: size.width / 2, y: size.height / 2)
        switch figure {
        case .hinge(let from, let to):
            hinge(&c, centre: centre, angle: Loop.mix(from, to, p))
        case .turn(let body, let toWide):
            turn(&c, centre: centre, body: body, toWide: toWide)
        case .lock(let body):
            device(&c, centre: centre, body: body, lit: 1 - p, rotation: 0)
            sideButton(&c, centre: centre, body: body, pressed: p > 0.25 && p < 0.7)
            symbol(&c, p < 0.7 ? "lock.open.fill" : "lock.fill", at: centre, size: 22, colour: p < 0.7 ? ink : .white)
        case .unlock(let body):
            device(&c, centre: centre, body: body, lit: p, rotation: 0)
            symbol(&c, p < 0.6 ? "lock.fill" : "lock.open.fill", at: CGPoint(x: centre.x, y: centre.y - 14), size: 20, colour: p < 0.6 ? .white : ink)
            // A swipe up from the bottom edge.
            let y = Loop.mix(centre.y + 44, centre.y + 12, min(p / 0.6, 1))
            var swipe = Path()
            swipe.move(to: CGPoint(x: centre.x, y: centre.y + 46))
            swipe.addLine(to: CGPoint(x: centre.x, y: y))
            c.stroke(swipe, with: .color(arrow), style: StrokeStyle(lineWidth: 3, lineCap: .round))
            arrowHead(&c, at: CGPoint(x: centre.x, y: y), pointing: -.pi / 2)
        case .systemPrompt(let body):
            device(&c, centre: centre, body: body, lit: 1, rotation: 0)
            prompt(&c, centre: centre)
        case .cable(let body, let into):
            cable(&c, centre: centre, body: body, inserted: into ? p : 1 - p)
        case .onThePhone(let body):
            device(&c, centre: centre, body: body, lit: 1, rotation: 0)
            let pulse = 1 + 0.18 * sin(p * .pi)
            symbol(&c, "hand.tap.fill", at: CGPoint(x: centre.x + 6, y: centre.y + 6), size: 28 * pulse, colour: arrow)
        }
    }

    // MARK: The Duo's hinge, seen from the front

    /// The left panel stays; the right one turns about the fold, `angle` degrees open (180 flat).
    func hinge(_ c: inout GraphicsContext, centre: CGPoint, angle: Double) {
        let w: CGFloat = 60, h: CGFloat = 84
        let fold = CGPoint(x: centre.x + 4, y: centre.y - 14)
        let theta = (180 - angle) * .pi / 180
        let left = CGRect(x: fold.x - w, y: fold.y - h / 2, width: w, height: h)
        c.fill(Path(roundedRect: left, cornerRadius: 7), with: .color(frame))
        c.fill(Path(roundedRect: left.insetBy(dx: 3, dy: 3), cornerRadius: 5), with: .color(screen))
        // The turning panel: its far edge at w·cos θ, a little taller as it comes towards you.
        let farX = fold.x + w * cos(theta)
        let grow = 1 + 0.16 * sin(theta)
        let farH = h * grow
        var panel = Path()
        panel.move(to: CGPoint(x: fold.x, y: fold.y - h / 2))
        panel.addLine(to: CGPoint(x: farX, y: fold.y - farH / 2))
        panel.addLine(to: CGPoint(x: farX, y: fold.y + farH / 2))
        panel.addLine(to: CGPoint(x: fold.x, y: fold.y + h / 2))
        panel.closeSubpath()
        let facingYou = cos(theta) > 0
        c.fill(panel, with: .color(frame))
        if facingYou, abs(farX - fold.x) > 8 {
            let inset = panel.applying(CGAffineTransform(translationX: -fold.x, y: -fold.y).concatenating(CGAffineTransform(scaleX: 0.92, y: 0.94)).concatenating(CGAffineTransform(translationX: fold.x + (farX - fold.x) * 0.04, y: fold.y)))
            c.fill(inset, with: .color(screen))
        } else if !facingYou {
            // Its back (the cover screen's side) when it has come over.
            let inset = panel.applying(CGAffineTransform(translationX: -fold.x, y: -fold.y).concatenating(CGAffineTransform(scaleX: 0.9, y: 0.92)).concatenating(CGAffineTransform(translationX: fold.x + (farX - fold.x) * 0.05, y: fold.y)))
            c.fill(inset, with: .color(back))
        }
        // The fold.
        var line = Path()
        line.move(to: CGPoint(x: fold.x, y: fold.y - h / 2))
        line.addLine(to: CGPoint(x: fold.x, y: fold.y + h / 2))
        c.stroke(line, with: .color(frame), lineWidth: 2)
        sideView(&c, at: CGPoint(x: centre.x, y: centre.y + 54), angle: angle)
    }

    /// The hinge from the side, with its angle: a quick read of "how open".
    func sideView(_ c: inout GraphicsContext, at o: CGPoint, angle: Double) {
        let len: CGFloat = 20
        var base = Path()
        base.move(to: CGPoint(x: o.x - len, y: o.y))
        base.addLine(to: o)
        let a = (180 - angle) * .pi / 180
        base.addLine(to: CGPoint(x: o.x + len * cos(a), y: o.y - len * sin(a)))
        c.stroke(base, with: .color(frame), style: StrokeStyle(lineWidth: 3.5, lineCap: .round, lineJoin: .round))
        c.draw(Text("\(Int(angle.rounded()))°").font(.system(size: 12, weight: .bold).monospacedDigit()).foregroundStyle(ink),
               at: CGPoint(x: o.x + 46, y: o.y - 4))
    }

    // MARK: Turns

    func turn(_ c: inout GraphicsContext, centre: CGPoint, body: Body, toWide: Bool) {
        // Each body is drawn tall; the open Duo is drawn wide (as a book) and turned for tall.
        let wideAt: Double = body == .duoOpen ? 0 : -90
        let tallAt: Double = body == .duoOpen ? -90 : 0
        let (from, to) = toWide ? (tallAt, wideAt) : (wideAt, tallAt)
        let degrees = Loop.mix(from, to, p)
        let r: CGFloat = 58
        let start = Angle.degrees(-60), end = Angle.degrees(-15)
        let clockwise = to > from
        device(&c, centre: centre, body: body, lit: 1, rotation: degrees, scale: body == .duoOpen ? 0.84 : 1)
        // The way it turns, round the device (drawn over it).
        var turnArc = Path()
        turnArc.addArc(center: centre, radius: r, startAngle: start, endAngle: end, clockwise: false)
        c.stroke(turnArc, with: .color(arrow.opacity(0.85)), style: StrokeStyle(lineWidth: 3, lineCap: .round))
        let tipAngle = clockwise ? end : start
        let tip = CGPoint(x: centre.x + r * cos(tipAngle.radians), y: centre.y + r * sin(tipAngle.radians))
        arrowHead(&c, at: tip, pointing: tipAngle.radians + (clockwise ? .pi / 2 : -.pi / 2))
    }

    // MARK: Devices

    func device(_ c: inout GraphicsContext, centre: CGPoint, body: Body, lit: Double, rotation: Double, scale: CGFloat = 1) {
        var g = c
        g.translateBy(x: centre.x, y: centre.y)
        g.rotate(by: .degrees(rotation))
        g.scaleBy(x: scale, y: scale)
        let lightScreen = mixColour(lit)
        switch body {
        case .duoOpen:
            let r = CGRect(x: -64, y: -45, width: 128, height: 90)
            g.fill(Path(roundedRect: r, cornerRadius: 8), with: .color(frame))
            g.fill(Path(roundedRect: r.insetBy(dx: 3.5, dy: 3.5), cornerRadius: 6), with: .color(lightScreen))
            var fold = Path()
            fold.move(to: CGPoint(x: 0, y: -45))
            fold.addLine(to: CGPoint(x: 0, y: 45))
            g.stroke(fold, with: .color(frame), lineWidth: 2)
        case .duoClosed, .phone:
            let w: CGFloat = body == .duoClosed ? 50 : 54
            let r = CGRect(x: -w / 2, y: -52, width: w, height: 104)
            g.fill(Path(roundedRect: r, cornerRadius: 10), with: .color(frame))
            g.fill(Path(roundedRect: r.insetBy(dx: 3.5, dy: 3.5), cornerRadius: 8), with: .color(lightScreen))
            // The island at the top, so tall and wide read at a glance.
            g.fill(Path(roundedRect: CGRect(x: -8, y: -46, width: 16, height: 4.5), cornerRadius: 2.25), with: .color(frame))
        }
    }

    func mixColour(_ lit: Double) -> Color {
        lit >= 0.5 ? screen.opacity(0.4 + 0.6 * lit) : screenOff.opacity(1 - lit * 0.6)
    }

    func sideButton(_ c: inout GraphicsContext, centre: CGPoint, body: Body, pressed: Bool) {
        let w: CGFloat = body == .duoClosed ? 50 : 54
        let x = centre.x + w / 2 + (pressed ? -0.5 : 1.5)
        c.fill(Path(roundedRect: CGRect(x: x, y: centre.y - 30, width: 3, height: 18), cornerRadius: 1.5), with: .color(frame))
        // The arrow pointing at it.
        let tipX = x + 6 + (pressed ? 0 : 5)
        var shaft = Path()
        shaft.move(to: CGPoint(x: tipX + 24, y: centre.y - 21))
        shaft.addLine(to: CGPoint(x: tipX, y: centre.y - 21))
        c.stroke(shaft, with: .color(arrow), style: StrokeStyle(lineWidth: 3, lineCap: .round))
        arrowHead(&c, at: CGPoint(x: tipX, y: centre.y - 21), pointing: .pi)
    }

    func prompt(_ c: inout GraphicsContext, centre: CGPoint) {
        let fade = p > 0.85 ? 1 - (p - 0.85) / 0.15 : 1
        var g = c
        g.opacity = fade
        let box = CGRect(x: centre.x - 34, y: centre.y - 26, width: 68, height: 52)
        g.fill(Path(roundedRect: box, cornerRadius: 8), with: .color(dark ? Color(white: 0.2) : .white))
        g.stroke(Path(roundedRect: box, cornerRadius: 8), with: .color(frame.opacity(0.4)), lineWidth: 1)
        for (i, width) in [44.0, 32.0].enumerated() {
            g.fill(Path(roundedRect: CGRect(x: centre.x - width / 2, y: box.minY + 8 + CGFloat(i) * 7, width: width, height: 3.5), cornerRadius: 1.75),
                   with: .color(frame.opacity(0.35)))
        }
        var divider = Path()
        divider.move(to: CGPoint(x: box.minX, y: box.maxY - 17))
        divider.addLine(to: CGPoint(x: box.maxX, y: box.maxY - 17))
        divider.move(to: CGPoint(x: centre.x, y: box.maxY - 17))
        divider.addLine(to: CGPoint(x: centre.x, y: box.maxY))
        g.stroke(divider, with: .color(frame.opacity(0.3)), lineWidth: 0.8)
        g.draw(Text("Don't").font(.system(size: 7.5)).foregroundStyle(Color.blue), at: CGPoint(x: centre.x - 17, y: box.maxY - 8.5))
        g.draw(Text("Allow").font(.system(size: 7.5, weight: .bold)).foregroundStyle(Color.blue), at: CGPoint(x: centre.x + 17, y: box.maxY - 8.5))
        // The tap on Allow.
        if p > 0.3 && p < 0.9 {
            let t = (p - 0.3) / 0.6
            let r = 4 + 9 * t
            let spot = CGPoint(x: centre.x + 17, y: box.maxY - 8.5)
            g.stroke(Path(ellipseIn: CGRect(x: spot.x - r, y: spot.y - r, width: 2 * r, height: 2 * r)), with: .color(arrow.opacity(1 - t * 0.7)), lineWidth: 2.5)
        }
    }

    func cable(_ c: inout GraphicsContext, centre: CGPoint, body: Body, inserted: Double) {
        let phoneCentre = CGPoint(x: centre.x - 26, y: centre.y - 18)
        let scale: CGFloat = 0.78
        device(&c, centre: phoneCentre, body: body, lit: 1, rotation: 0, scale: scale)
        let bottom = phoneCentre.y + 52 * scale
        let plugTop = bottom - 1 + CGFloat(1 - inserted) * 22
        // The plug and its cable, round to the Mac.
        c.fill(Path(roundedRect: CGRect(x: phoneCentre.x - 5, y: plugTop, width: 10, height: 12), cornerRadius: 2), with: .color(frame))
        var lead = Path()
        lead.move(to: CGPoint(x: phoneCentre.x, y: plugTop + 12))
        lead.addCurve(to: CGPoint(x: centre.x + 56, y: centre.y + 22), control1: CGPoint(x: phoneCentre.x, y: plugTop + 34), control2: CGPoint(x: centre.x + 40, y: centre.y + 64))
        c.stroke(lead, with: .color(frame), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
        symbol(&c, "laptopcomputer", at: CGPoint(x: centre.x + 60, y: centre.y + 6), size: 30, colour: frame)
        // Which way the plug goes.
        let up = figure == .cable(body, pluggingIn: true)
        let ax = phoneCentre.x + 16
        var shaft = Path()
        shaft.move(to: CGPoint(x: ax, y: bottom + (up ? 24 : 4)))
        shaft.addLine(to: CGPoint(x: ax, y: bottom + (up ? 4 : 24)))
        c.stroke(shaft, with: .color(arrow), style: StrokeStyle(lineWidth: 3, lineCap: .round))
        arrowHead(&c, at: CGPoint(x: ax, y: bottom + (up ? 4 : 24)), pointing: up ? -.pi / 2 : .pi / 2)
    }

    // MARK: Small parts

    func arrowHead(_ c: inout GraphicsContext, at tip: CGPoint, pointing angle: Double) {
        let len: CGFloat = 8, spread = 0.55
        var head = Path()
        head.move(to: tip)
        head.addLine(to: CGPoint(x: tip.x - len * cos(angle - spread), y: tip.y - len * sin(angle - spread)))
        head.addLine(to: CGPoint(x: tip.x - len * cos(angle + spread), y: tip.y - len * sin(angle + spread)))
        head.closeSubpath()
        c.fill(head, with: .color(arrow))
    }

    func symbol(_ c: inout GraphicsContext, _ name: String, at point: CGPoint, size: CGFloat, colour: Color) {
        c.draw(Text(Image(systemName: name)).font(.system(size: size)).foregroundStyle(colour), at: point)
    }
}
