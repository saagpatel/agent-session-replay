import AppKit
#if canImport(SessionStripCore)
import SessionStripCore
#endif

/// The whole preview: headline, strip, plain sentences, last message.
/// For files that are not Claude Code sessions it shows the first lines as text.
public final class PreviewContentView: NSView {
    public static let preferredSize = NSSize(width: 760, height: 440)

    private let background: Bool

    public init(fileName: String, scan: SessionScan, timeZone: TimeZone = .current, drawBackground: Bool = false) {
        self.background = drawBackground
        super.init(frame: NSRect(origin: .zero, size: Self.preferredSize))
        let summary = SessionSummary(scan: scan, timeZone: timeZone)

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 22),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -18),
        ])

        func label(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = .labelColor, lines: Int = 0) -> NSTextField {
            let f = NSTextField(wrappingLabelWithString: text)
            f.font = .systemFont(ofSize: size, weight: weight)
            f.textColor = color
            f.maximumNumberOfLines = lines
            f.isSelectable = false
            f.preferredMaxLayoutWidth = Self.preferredSize.width - 48
            return f
        }
        func add(_ v: NSView, fill: Bool = true) {
            stack.addArrangedSubview(v)
            if fill { v.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        }

        add(label(fileName, size: 12, color: .secondaryLabelColor, lines: 1))
        add(label(summary.headline, size: 22, weight: .semibold))

        if scan.kind == .claudeSession {
            let strip = StripView(frame: .zero)
            strip.calls = scan.calls
            strip.setAccessibilityLabel(summary.accessibilityLabel)
            strip.translatesAutoresizingMaskIntoConstraints = false
            strip.heightAnchor.constraint(equalToConstant: 56).isActive = true
            add(strip)
            add(legend())
        }
        for d in summary.details { add(label(d, size: 14, color: .labelColor)) }

        if let last = summary.lastMessage {
            add(label(summary.lastMessageTitle, size: 12, weight: .semibold, color: .secondaryLabelColor, lines: 1))
            add(label(last, size: 13, color: .labelColor, lines: 6))
        }
        if (scan.kind == .codexRollout || scan.kind == .otherJSONL) && !scan.headLines.isEmpty {
            let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 600, height: 200))
            text.isEditable = false
            text.isSelectable = true
            text.drawsBackground = false
            text.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
            text.textColor = .labelColor
            text.string = scan.headLines.joined(separator: "\n")
            text.textContainer?.lineBreakMode = .byTruncatingTail
            text.textContainer?.widthTracksTextView = true
            text.isVerticallyResizable = true
            text.autoresizingMask = [.width]
            let scroll = NSScrollView()
            scroll.documentView = text
            scroll.hasVerticalScroller = true
            scroll.drawsBackground = false
            scroll.borderType = .noBorder
            scroll.translatesAutoresizingMaskIntoConstraints = false
            scroll.heightAnchor.constraint(equalToConstant: 200).isActive = true
            scroll.setAccessibilityLabel("First lines of the file")
            add(scroll)
        }
    }

    public required init?(coder: NSCoder) { fatalError("not used") }

    public override var isFlipped: Bool { true }

    public override func draw(_ dirtyRect: NSRect) {
        if background {
            NSColor.windowBackgroundColor.setFill()
            bounds.fill()
        }
        super.draw(dirtyRect)
    }

    private func legend() -> NSView {
        func part(_ glyph: String, _ color: NSColor, _ text: String) -> NSAttributedString {
            let s = NSMutableAttributedString(string: glyph + " ", attributes: [.foregroundColor: color, .font: NSFont.systemFont(ofSize: 13, weight: .bold)])
            s.append(NSAttributedString(string: text, attributes: [.foregroundColor: NSColor.secondaryLabelColor, .font: NSFont.systemFont(ofSize: 12)]))
            return s
        }
        let all = NSMutableAttributedString()
        all.append(part("▮", .labelColor, "call with a result"))
        all.append(NSAttributedString(string: "     "))
        all.append(part("▮", .systemRed, "call that failed"))
        all.append(NSAttributedString(string: "     "))
        all.append(part("▯ ○", .secondaryLabelColor, "call with no result"))
        let f = NSTextField(labelWithAttributedString: all)
        f.setAccessibilityElement(false)
        return f
    }
}
