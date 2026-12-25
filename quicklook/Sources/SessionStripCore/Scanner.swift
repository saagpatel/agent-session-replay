import Foundation

/// What a `.jsonl` file turned out to be.
public enum FileKind: Equatable, Sendable {
    case empty
    case claudeSession
    case codexRollout
    case otherJSONL
}

public enum CallState: UInt8, Sendable {
    case answered = 0
    case failed = 1
    case unanswered = 2
}

/// Everything the preview needs, gathered in one pass over the file.
public struct SessionScan: Sendable {
    public var kind: FileKind = .empty
    /// One entry per `tool_use` entry in the file, in file order.
    public var calls: [UInt8] = []
    public var failedCount = 0
    public var unansweredCount = 0
    /// Entries whose id already appeared earlier in the file.
    public var repeatedIDCount = 0
    public var firstTime: Date?
    public var lastTime: Date?
    /// The last text the agent wrote, or the error that stood in for it. A helper's text
    /// counts only in the helper's own file, where every message is marked as a sidechain.
    public var lastMessage: String?
    public var lastMessageIsAPIError = false
    public var headLines: [String] = []
    public var lineCount = 0
    public var unreadableLineCount = 0
    public var skippedOversizedLines = 0
    public var byteCount: Int64 = 0

    public var callCount: Int { calls.count }
    /// Lines whose calls and results are not in the counts above.
    public var missedLineCount: Int { unreadableLineCount + skippedOversizedLines }
    public var runLength: TimeInterval? {
        guard let a = firstTime, let b = lastTime else { return nil }
        return max(0, b.timeIntervalSince(a))
    }
    public init() {}
}

/// Streams a file line by line. It never holds more than one chunk plus one
/// line, so memory stays small on very large files.
public final class SessionScanner {
    private var carry: [UInt8] = []
    private var skippingLine = false
    /// A line grows in memory to about twice its size, and a preview must stay small.
    private let maxLine: Int
    private let headLineLimit = 12
    private let headLineBytes = 240

    private var scan = SessionScan()
    private var callIDs: [String] = []
    private var resultErrors: [String: Bool] = [:]
    private var sawClaude = false
    private var sawMainThread = false
    private var helperMessage: (text: String, isAPIError: Bool)?
    private var sawCodex = false
    private var sawAnyObject = false
    private var minTime = Double.infinity
    private var maxTime = -Double.infinity

    public init(maxLine: Int = 32 << 20) { self.maxLine = maxLine }

    public func consume(_ chunk: UnsafeRawBufferPointer) {
        guard let base = chunk.baseAddress?.assumingMemoryBound(to: UInt8.self), chunk.count > 0 else { return }
        var pos = 0
        let n = chunk.count
        while pos < n {
            if let nl = memchr(base + pos, 0x0A, n - pos) {
                let end = base.distance(to: nl.assumingMemoryBound(to: UInt8.self))
                if skippingLine {
                    skippingLine = false
                } else if carry.count + (end - pos) > maxLine {
                    skipOversized()
                } else if carry.isEmpty {
                    process(base + pos, end - pos)
                } else {
                    carry.append(contentsOf: UnsafeBufferPointer(start: base + pos, count: end - pos))
                    carry.withUnsafeBufferPointer { process($0.baseAddress!, $0.count) }
                    carry.removeAll(keepingCapacity: true)
                }
                pos = end + 1
            } else {
                if !skippingLine {
                    if carry.count + (n - pos) > maxLine {
                        skippingLine = true
                        skipOversized()
                    } else {
                        carry.append(contentsOf: UnsafeBufferPointer(start: base + pos, count: n - pos))
                    }
                }
                pos = n
            }
        }
    }

    private func skipOversized() {
        carry.removeAll(keepingCapacity: false)
        scan.skippedOversizedLines += 1
        scan.lineCount += 1
    }

    public func finish() -> SessionScan {
        if !carry.isEmpty {
            carry.withUnsafeBufferPointer { process($0.baseAddress!, $0.count) }
            carry.removeAll()
        }
        var seen = Set<String>()
        seen.reserveCapacity(callIDs.count)
        var states = [UInt8](repeating: 0, count: callIDs.count)
        for (i, id) in callIDs.enumerated() {
            if !seen.insert(id).inserted { scan.repeatedIDCount += 1 }
            if let failed = resultErrors[id] {
                if failed { states[i] = CallState.failed.rawValue; scan.failedCount += 1 }
            } else {
                states[i] = CallState.unanswered.rawValue
                scan.unansweredCount += 1
            }
        }
        scan.calls = states
        // A line that was too long to read may have been the main thread speaking.
        if !sawMainThread, scan.skippedOversizedLines == 0, let helperMessage {
            scan.lastMessage = helperMessage.text
            scan.lastMessageIsAPIError = helperMessage.isAPIError
        }
        if minTime.isFinite { scan.firstTime = Date(timeIntervalSince1970: minTime) }
        if maxTime.isFinite { scan.lastTime = Date(timeIntervalSince1970: maxTime) }
        if scan.lineCount == 0 {
            scan.kind = .empty
        } else if sawClaude {
            scan.kind = .claudeSession
        } else if sawCodex {
            scan.kind = .codexRollout
        } else {
            scan.kind = .otherJSONL
        }
        if scan.kind != .claudeSession {
            // Calls are only meaningful for Claude Code sessions.
            scan.calls = []
            scan.failedCount = 0
            scan.unansweredCount = 0
            scan.repeatedIDCount = 0
        }
        return scan
    }

    // MARK: one line

    private func process(_ p: UnsafePointer<UInt8>, _ count: Int) {
        // Ignore a trailing carriage return and blank lines.
        var len = count
        if len > 0 && p[len - 1] == 0x0D { len -= 1 }
        if len == 0 { return }
        scan.lineCount += 1
        if scan.headLines.count < headLineLimit {
            let cut = wholeCharacters(p, upTo: min(len, headLineBytes), of: len)
            scan.headLines.append(String(decoding: UnsafeBufferPointer(start: p, count: cut), as: UTF8.self) + (len > cut ? "…" : ""))
        }
        var parser = LineParser(base: p, end: len)
        guard parser.parseTopLevel() else {
            scan.unreadableLineCount += 1
            return
        }
        sawAnyObject = true
        let type = parser.lineType.map { string(p, $0) }
        if let type {
            if (type == "user" || type == "assistant") && (parser.hasMessage || parser.hasSessionID) {
                sawClaude = true
                if !parser.isSidechain { sawMainThread = true }
            }
            if parser.hasPayload && (type == "session_meta" || type == "response_item" || type == "event_msg" || type == "turn_context") {
                sawCodex = true
            }
        }
        for id in parser.callIDs { callIDs.append(string(p, id)) }
        for r in parser.results {
            let id = string(p, r.id)
            resultErrors[id] = (resultErrors[id] ?? false) || r.isError
        }
        if let ts = parser.timestamp, let t = parseISO(p, ts) {
            if t < minTime { minTime = t }
            if t > maxTime { maxTime = t }
        }
        if type == "assistant", let text = parser.lastText {
            let decoded = decodeJSONFragment(p, text, maxSource: 2400)
            if !decoded.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if parser.isSidechain {
                    helperMessage = (decoded, parser.isAPIError)
                } else {
                    scan.lastMessage = decoded
                    scan.lastMessageIsAPIError = parser.isAPIError
                }
            }
        }
    }

    private func string(_ p: UnsafePointer<UInt8>, _ r: Range<Int>) -> String {
        String(decoding: UnsafeBufferPointer(start: p + r.lowerBound, count: r.count), as: UTF8.self)
    }

    public func setByteCount(_ n: Int64) { scan.byteCount = n }
}

// MARK: - file entry point

public enum SessionStrip {
    /// Scans a file from disk. Opens it read-only and reads it in 1 MiB chunks.
    public static func scan(fileAt url: URL) throws -> SessionScan {
        let fd = open(url.path, O_RDONLY)
        guard fd >= 0 else { throw CocoaError(.fileReadNoSuchFile) }
        defer { close(fd) }
        let scanner = SessionScanner()
        let size = 1 << 20
        let buf = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: 16)
        defer { buf.deallocate() }
        var total: Int64 = 0
        while true {
            let n = read(fd, buf, size)
            if n < 0 { throw CocoaError(.fileReadUnknown) }
            if n == 0 { break }
            total += Int64(n)
            scanner.consume(UnsafeRawBufferPointer(start: buf, count: n))
        }
        scanner.setByteCount(total)
        var result = scanner.finish()
        if total == 0 { result.kind = .empty }
        return result
    }
}

// MARK: - helpers

/// "2026-12-24T10:11:12.345Z" to seconds since 1970. Returns nil for other shapes.
func parseISO(_ p: UnsafePointer<UInt8>, _ r: Range<Int>) -> Double? {
    let n = r.count
    guard n >= 20 else { return nil }
    let s = p + r.lowerBound
    func d(_ i: Int) -> Int? { let v = Int(s[i]) - 48; return (0...9).contains(v) ? v : nil }
    func num(_ a: Int, _ len: Int) -> Int? {
        var v = 0
        for i in a..<(a + len) { guard let x = d(i) else { return nil }; v = v * 10 + x }
        return v
    }
    guard let y = num(0, 4), s[4] == 0x2D, let mo = num(5, 2), s[7] == 0x2D, let da = num(8, 2),
          s[10] == 0x54, let h = num(11, 2), let mi = num(14, 2), let se = num(17, 2) else { return nil }
    var frac = 0.0
    var i = 19
    if i < n, s[i] == 0x2E {
        i += 1
        var scale = 0.1
        while i < n, let x = d(i) { frac += Double(x) * scale; scale /= 10; i += 1 }
    }
    guard i < n, s[i] == 0x5A else { return nil }  // UTC only
    // days from civil
    let yy = mo <= 2 ? y - 1 : y
    let era = (yy >= 0 ? yy : yy - 399) / 400
    let yoe = yy - era * 400
    let doy = (153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5 + da - 1
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    let days = era * 146097 + doe - 719468
    return Double(days) * 86400 + Double(h * 3600 + mi * 60 + se) + frac
}

/// The same cut, or up to three bytes earlier, so that no character is cut in two.
func wholeCharacters(_ p: UnsafePointer<UInt8>, upTo cut: Int, of end: Int) -> Int {
    guard cut < end else { return cut }
    var at = cut
    while at > 0, cut - at < 3, p[at] & 0xC0 == 0x80 { at -= 1 }
    return p[at] & 0xC0 == 0x80 ? cut : at
}

/// Decodes the start of a JSON string body (without quotes) into text.
func decodeJSONFragment(_ p: UnsafePointer<UInt8>, _ r: Range<Int>, maxSource: Int) -> String {
    var end = min(r.upperBound, r.lowerBound + maxSource)
    let truncated = end < r.upperBound
    if truncated {
        end = max(r.lowerBound, wholeCharacters(p, upTo: end, of: r.upperBound))
        // Do not stop inside an escape.
        var b = end - 1
        var slashes = 0
        while b >= r.lowerBound && p[b] == 0x5C { slashes += 1; b -= 1 }
        if slashes % 2 == 1 { end -= 1 }
        // \uXXXX cut short
        if let u = (max(r.lowerBound, end - 5)..<end).last(where: { p[$0] == 0x5C }), end - u < 6, u + 1 < end, p[u + 1] == 0x75 { end = u }
    }
    var out = [UInt8]()
    out.reserveCapacity(end - r.lowerBound)
    var i = r.lowerBound
    func hex(_ at: Int) -> UInt32? {
        guard at + 4 <= end else { return nil }
        var v: UInt32 = 0
        for k in 0..<4 {
            let c = p[at + k]
            var x: UInt32
            switch c {
            case 0x30...0x39: x = UInt32(c) - 0x30
            case 0x61...0x66: x = UInt32(c) - 0x61 + 10
            case 0x41...0x46: x = UInt32(c) - 0x41 + 10
            default: return nil
            }
            v = v << 4 | x
        }
        return v
    }
    func put(_ scalar: UInt32) {
        let u = Unicode.Scalar(scalar) ?? "\u{FFFD}"
        out.append(contentsOf: Array(String(Character(u)).utf8))
    }
    while i < end {
        let c = p[i]
        if c != 0x5C { out.append(c); i += 1; continue }
        guard i + 1 < end else { break }
        let e = p[i + 1]
        i += 2
        switch e {
        case 0x6E: out.append(0x0A)
        case 0x74: out.append(0x09)
        case 0x72: out.append(0x0D)
        case 0x62, 0x66: out.append(0x20)
        case 0x75:
            guard var v = hex(i) else { put(0xFFFD); continue }
            i += 4
            if (0xD800..<0xDC00).contains(v) {
                if i + 6 <= end, p[i] == 0x5C, p[i + 1] == 0x75, let lo = hex(i + 2), (0xDC00..<0xE000).contains(lo) {
                    v = 0x10000 + ((v - 0xD800) << 10) + (lo - 0xDC00)
                    i += 6
                } else if truncated && i == end {
                    continue  // the cut took the second half of this character
                } else { v = 0xFFFD }
            } else if (0xDC00..<0xE000).contains(v) { v = 0xFFFD }
            put(v)
        default: out.append(e)  // \" \\ \/
        }
    }
    var s = String(decoding: out, as: UTF8.self)
    if truncated { s += "…" }
    return s
}
