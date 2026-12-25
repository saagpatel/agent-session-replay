import Foundation

/// One column of the strip. Each call lands in exactly one bin.
public struct StripBin: Equatable, Sendable {
    public var answered = 0
    public var failed = 0
    public var unanswered = 0
    public var total: Int { answered + failed + unanswered }
}

public enum StripLayout {
    /// Fewest points between tick centres before ticks are merged.
    public static let minPitch = 3.0
    /// Errors are never drawn narrower than this, in points.
    public static let minErrorWidth = 1.5

    /// Number of columns for `count` calls on a strip `width` points wide.
    public static func slotCount(callCount: Int, width: Double) -> Int {
        guard callCount > 0, width > 0 else { return 0 }
        let fit = max(1, Int((width / minPitch).rounded(.down)))
        return min(callCount, fit)
    }

    /// Spreads calls evenly over `slots` columns, keeping file order.
    public static func bins(calls: [UInt8], slots: Int) -> [StripBin] {
        guard slots > 0, !calls.isEmpty else { return [] }
        var bins = [StripBin](repeating: StripBin(), count: slots)
        let n = calls.count
        for (i, c) in calls.enumerated() {
            let b = min(slots - 1, i * slots / n)
            switch CallState(rawValue: c) {
            case .failed: bins[b].failed += 1
            case .unanswered: bins[b].unanswered += 1
            default: bins[b].answered += 1
            }
        }
        return bins
    }
}

/// Plain sentences for the screen and for VoiceOver.
public struct SessionSummary: Sendable {
    public var headline: String
    public var details: [String]
    public var lastMessage: String?
    public var lastMessageTitle = "Last message from the agent"
    public var accessibilityLabel: String

    public init(scan: SessionScan, timeZone: TimeZone = .current) {
        switch scan.kind {
        case .claudeSession:
            let calls = scan.callCount, missed = scan.missedLineCount
            var parts: [String] = []
            parts.append(calls == 0 ? (missed > 0 ? "No tool call could be read in this session." : "This session made no tool calls.") :
                "\(Self.count(calls, "tool call", "tool calls")) in this session.")
            if calls > 0 {
                parts.append(scan.failedCount == 0 ? (missed > 0 ? "None of these is known to have failed." : "None of them failed.") :
                    "\(Self.count(scan.failedCount, "call", "calls")) failed (red).")
                if scan.unansweredCount > 0 {
                    parts.append("\(Self.count(scan.unansweredCount, "call", "calls")) had no result in the file (hollow, not red).")
                }
                if scan.repeatedIDCount > 0 {
                    parts.append("\(Self.count(scan.repeatedIDCount, "entry repeats", "entries repeat")) an earlier call id, so the file lists the call again.")
                }
            }
            if missed > 0 {
                parts.append("\(Self.count(missed, "line", "lines")) could not be read, so calls or failures may be missing here.")
            }
            headline = parts[0]
            details = Array(parts.dropFirst())
            var time: [String] = []
            if let len = scan.runLength, let a = scan.firstTime, let b = scan.lastTime {
                time.append("Run length: \(Self.duration(len)).")
                time.append("From \(Self.stamp(a, timeZone)) to \(Self.stamp(b, timeZone, dateIfSameDay: a)).")
            } else {
                time.append("The file has no readable timestamps, so there is no run length.")
            }
            details += time
            lastMessage = scan.lastMessage
            if scan.lastMessageIsAPIError { lastMessageTitle = "The agent's last line is an API error" }
            accessibilityLabel = "Tool call strip. " + parts.joined(separator: " ") + " " + time.first!
        case .codexRollout:
            headline = "This is a Codex rollout, not a Claude Code session."
            details = ["Session Strip only reads Claude Code sessions. The first lines are shown below as plain text."]
            lastMessage = nil
            accessibilityLabel = headline
        case .otherJSONL:
            headline = "This is a .jsonl file, but not a saved Claude Code session."
            details = ["It has \(Self.count(scan.lineCount, "line", "lines"))" +
                (scan.unreadableLineCount > 0 ? ", \(scan.unreadableLineCount) of them not a JSON object." : ".") +
                (scan.skippedOversizedLines > 0 ? " \(Self.count(scan.skippedOversizedLines, "line was", "lines were")) too long to read." : "") +
                (scan.headLines.isEmpty ? "" : " The first lines are shown below as plain text.")]
            lastMessage = nil
            accessibilityLabel = headline
        case .empty:
            headline = "This file is empty."
            details = []
            lastMessage = nil
            accessibilityLabel = headline
        }
    }

    static func count(_ n: Int, _ one: String, _ many: String) -> String {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        let s = f.string(from: NSNumber(value: n)) ?? String(n)
        return "\(s) \(n == 1 ? one : many)"
    }

    public static func duration(_ t: TimeInterval) -> String {
        let s = Int(t.rounded())
        if s < 1 { return "under one second" }
        if s < 60 { return s == 1 ? "1 second" : "\(s) seconds" }
        let m = s / 60
        if m < 60 { return "\(m) min \(s % 60) s" }
        let h = m / 60
        if h < 48 { return "\(h) h \(m % 60) min" }
        return "\(h / 24) days \(h % 24) h"
    }

    /// For example "Dec 24, 2026, 3:04 PM PST". The zone is always named.
    public static func stamp(_ d: Date, _ tz: TimeZone, dateIfSameDay other: Date? = nil) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.timeZone = tz
        f.dateFormat = "MMM d, yyyy, h:mm a zzz"
        if let other {
            let g = DateFormatter()
            g.locale = f.locale
            g.timeZone = tz
            g.dateFormat = "yyyy-MM-dd"
            if g.string(from: d) == g.string(from: other) {
                f.dateFormat = "h:mm a zzz"
            }
        }
        return f.string(from: d)
    }
}
