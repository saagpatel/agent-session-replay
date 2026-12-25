import AppKit
#if canImport(SessionStripCore)
import SessionStripCore
#endif

/// The strip: one tick per tool call, in file order. Red ticks are failures,
/// hollow ticks are calls with no result in the file. When ticks would be
/// closer than a few points they are merged. Where a tick is too narrow to look
/// hollow, a call with no result gets a ring, and failures are drawn last. So
/// both stay visible.
public final class StripView: NSView {
    public var calls: [UInt8] = [] { didSet { needsDisplay = true } }

    public override var isFlipped: Bool { true }
    public override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 56) }

    public override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
    }
    public required init?(coder: NSCoder) { fatalError("not used") }

    public override func draw(_ dirtyRect: NSRect) {
        let w = bounds.width
        let h = bounds.height
        // Track
        NSColor.quaternaryLabelColor.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
        guard !calls.isEmpty, w > 8 else { return }

        let inset = 6.0
        let usable = w - inset * 2
        let slots = StripLayout.slotCount(callCount: calls.count, width: usable)
        let bins = StripLayout.bins(calls: calls, slots: slots)
        let pitch = usable / Double(slots)
        let maxCount = max(1, bins.map(\.total).max() ?? 1)
        let merged = calls.count > slots
        let tickW = merged ? max(StripLayout.minErrorWidth, min(2.5, pitch - 0.5)) : min(3.0, max(StripLayout.minErrorWidth, pitch - 1))
        let top = 8.0, bottom = h - 8.0

        func x(_ i: Int) -> Double { inset + pitch * (Double(i) + 0.5) - tickW / 2 }

        // 1. calls with a normal result
        for (i, b) in bins.enumerated() where b.answered > 0 {
            let strength = merged ? 0.35 + 0.65 * Double(b.answered) / Double(maxCount) : 0.8
            NSColor.labelColor.withAlphaComponent(strength).setFill()
            NSBezierPath(rect: NSRect(x: x(i), y: top + 6, width: tickW, height: (bottom - top) - 12)).fill()
        }
        // 2. calls with no result: hollow, neither red nor normal
        NSColor.secondaryLabelColor.setStroke()
        for (i, b) in bins.enumerated() where b.unanswered > 0 {
            if tickW < 3 {
                let ring = NSBezierPath(ovalIn: NSRect(x: x(i) + tickW / 2 - 3, y: h / 2 - 3, width: 6, height: 6))
                NSColor.windowBackgroundColor.setFill()
                ring.fill()
                NSColor.labelColor.setStroke()
                ring.lineWidth = 1.5
                ring.stroke()
                continue
            }
            let r = NSRect(x: x(i) + 0.5, y: top + 10, width: tickW - 1 < 1 ? 1 : tickW - 1, height: (bottom - top) - 20)
            let p = NSBezierPath(rect: r)
            p.lineWidth = 1
            p.stroke()
        }
        // 3. failures last, taller than the rest, never under 1.5 pt wide
        NSColor.systemRed.setFill()
        for (i, b) in bins.enumerated() where b.failed > 0 {
            let ew = max(StripLayout.minErrorWidth, tickW)
            NSBezierPath(rect: NSRect(x: x(i) + tickW / 2 - ew / 2, y: top - 4, width: ew, height: (bottom - top) + 8)).fill()
        }
    }
}
