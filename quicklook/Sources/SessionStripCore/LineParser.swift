import Foundation

/// A small JSON walker for one line of bytes. It never builds a tree.
/// It reports, for every entry of `message.content`, whether it is a `tool_use`
/// (with its id) or a `tool_result` (with its `tool_use_id` and `is_error`),
/// and it keeps the last `text` entry it saw. Objects that look the same anywhere
/// else, such as in the record of what a helper agent returned, are not calls of
/// this session. Strings are skipped with memchr, so long tool outputs cost almost nothing.
struct LineParser {
    struct Result { var id: Range<Int>; var isError: Bool }
    private enum Place { case line, message, content, entry, elsewhere }

    let base: UnsafePointer<UInt8>
    let end: Int
    var i = 0

    // Output for the line.
    var lineType: Range<Int>?
    var timestamp: Range<Int>?
    var hasMessage = false
    var hasPayload = false
    var hasSessionID = false
    var isSidechain = false
    var isAPIError = false
    var callIDs: [Range<Int>] = []
    var results: [Result] = []
    var lastText: Range<Int>?

    init(base: UnsafePointer<UInt8>, end: Int) {
        self.base = base
        self.end = end
    }

    private struct Frame {
        var type: Range<Int>?
        var id: Range<Int>?
        var toolUseID: Range<Int>?
        var text: Range<Int>?
        var isError = false
    }

    mutating func parseTopLevel() -> Bool {
        skipWS()
        guard i < end, base[i] == 0x7B else { return false }
        return parseObject(depth: 0, place: .line)
    }

    // MARK: scanning

    @inline(__always) private mutating func skipWS() {
        while i < end {
            let c = base[i]
            if c == 0x20 || c == 0x0A || c == 0x09 || c == 0x0D { i += 1 } else { break }
        }
    }

    /// At an opening quote. Returns the body range and moves past the closing quote.
    private mutating func scanString() -> Range<Int>? {
        let start = i + 1
        var j = start
        while j < end {
            guard let q = memchr(base + j, 0x22, end - j) else { return nil }
            let k = base.distance(to: q.assumingMemoryBound(to: UInt8.self))
            var b = k - 1
            var slashes = 0
            while b >= start && base[b] == 0x5C { slashes += 1; b -= 1 }
            if slashes % 2 == 0 {
                i = k + 1
                return start..<k
            }
            j = k + 1
        }
        return nil
    }

    private func equals(_ r: Range<Int>, _ s: StaticString) -> Bool {
        guard r.count == s.utf8CodeUnitCount else { return false }
        return memcmp(base + r.lowerBound, s.utf8Start, r.count) == 0
    }

    private mutating func literal(_ s: StaticString) -> Bool {
        let n = s.utf8CodeUnitCount
        guard i + n <= end, memcmp(base + i, s.utf8Start, n) == 0 else { return false }
        i += n
        return true
    }

    private mutating func parseObject(depth: Int, place: Place) -> Bool {
        guard depth < 64 else { return false }
        i += 1  // {
        var f = Frame()
        while true {
            skipWS()
            guard i < end else { return false }
            if base[i] == 0x7D { i += 1; break }
            guard base[i] == 0x22, let key = scanString() else { return false }
            skipWS()
            guard i < end, base[i] == 0x3A else { return false }
            i += 1
            skipWS()
            guard i < end else { return false }
            let c = base[i]
            switch c {
            case 0x22:
                guard let v = scanString() else { return false }
                if equals(key, "type") {
                    f.type = v
                    if depth == 0 { lineType = v }
                } else if equals(key, "id") { f.id = v }
                else if equals(key, "tool_use_id") { f.toolUseID = v }
                else if equals(key, "text") { f.text = v }
                else if depth == 0 {
                    if equals(key, "timestamp") { timestamp = v }
                    else if equals(key, "sessionId") { hasSessionID = true }
                }
            case 0x7B:
                if depth == 0 {
                    if equals(key, "message") { hasMessage = true }
                    else if equals(key, "payload") { hasPayload = true }
                }
                let inside: Place = place == .line && equals(key, "message") ? .message : .elsewhere
                guard parseObject(depth: depth + 1, place: inside) else { return false }
            case 0x5B:
                let inside: Place = place == .message && equals(key, "content") ? .content : .elsewhere
                guard parseArray(depth: depth + 1, place: inside) else { return false }
            case 0x74:
                guard literal("true") else { return false }
                if equals(key, "is_error") { f.isError = true }
                else if depth == 0 && equals(key, "isSidechain") { isSidechain = true }
                else if depth == 0 && equals(key, "isApiErrorMessage") { isAPIError = true }
            case 0x66:
                guard literal("false") else { return false }
            case 0x6E:
                guard literal("null") else { return false }
            default:
                guard skipNumber() else { return false }
            }
            skipWS()
            guard i < end else { return false }
            if base[i] == 0x2C { i += 1; continue }
            if base[i] == 0x7D { i += 1; break }
            return false
        }
        // Object closed: look at what it is.
        if place == .entry, let t = f.type {
            if equals(t, "tool_use"), let id = f.id { callIDs.append(id) }
            else if equals(t, "tool_result"), let id = f.toolUseID { results.append(Result(id: id, isError: f.isError)) }
            else if equals(t, "text"), let text = f.text { lastText = text }
        }
        return true
    }

    private mutating func parseArray(depth: Int, place: Place) -> Bool {
        guard depth < 64 else { return false }
        i += 1  // [
        while true {
            skipWS()
            guard i < end else { return false }
            if base[i] == 0x5D { i += 1; return true }
            switch base[i] {
            case 0x22: guard scanString() != nil else { return false }
            case 0x7B: guard parseObject(depth: depth + 1, place: place == .content ? .entry : .elsewhere) else { return false }
            case 0x5B: guard parseArray(depth: depth + 1, place: .elsewhere) else { return false }
            case 0x74: guard literal("true") else { return false }
            case 0x66: guard literal("false") else { return false }
            case 0x6E: guard literal("null") else { return false }
            default: guard skipNumber() else { return false }
            }
            skipWS()
            guard i < end else { return false }
            if base[i] == 0x2C { i += 1; continue }
            if base[i] == 0x5D { i += 1; return true }
            return false
        }
    }

    private mutating func skipNumber() -> Bool {
        let start = i
        while i < end {
            let c = base[i]
            if (c >= 0x30 && c <= 0x39) || c == 0x2D || c == 0x2B || c == 0x2E || c == 0x65 || c == 0x45 { i += 1 } else { break }
        }
        return i > start
    }
}
