import Foundation
@testable import SessionStripCore

/// Builds small synthetic Claude Code style files. Nothing here comes from a real session.
enum Synth {
    static func ts(_ sec: Int) -> String {
        let base = 1_800_000_000 + sec  // 2027-01-15 08:00:00 UTC onward
        let d = Date(timeIntervalSince1970: TimeInterval(base))
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f.string(from: d)
    }

    static func assistantCalls(_ ids: [String], at sec: Int, text: String? = nil, sidechain: Bool = false) -> String {
        var blocks: [String] = []
        if let text { blocks.append("{\"type\":\"text\",\"text\":\(json(text))}") }
        for id in ids { blocks.append("{\"type\":\"tool_use\",\"id\":\"\(id)\",\"name\":\"Bash\",\"input\":{\"command\":\"echo hi\"}}") }
        return "{\"type\":\"assistant\",\"sessionId\":\"s1\",\"isSidechain\":\(sidechain),\"timestamp\":\"\(ts(sec))\",\"message\":{\"role\":\"assistant\",\"content\":[\(blocks.joined(separator: ","))]}}"
    }

    static func result(_ id: String, error: Bool?, at sec: Int, keyOrderFlipped: Bool = false) -> String {
        let err = error.map { ",\"is_error\":\($0)" } ?? ""
        let block = keyOrderFlipped
            ? "{\"content\":\"output with \\\"quotes\\\" and {\\\"type\\\":\\\"tool_use\\\"}\"\(err),\"type\":\"tool_result\",\"tool_use_id\":\"\(id)\"}"
            : "{\"tool_use_id\":\"\(id)\",\"type\":\"tool_result\",\"content\":\"ok\"\(err)}"
        return "{\"type\":\"user\",\"sessionId\":\"s1\",\"timestamp\":\"\(ts(sec))\",\"message\":{\"role\":\"user\",\"content\":[\(block)]}}"
    }

    static func json(_ s: String) -> String {
        let d = try! JSONSerialization.data(withJSONObject: [s], options: [])
        let t = String(decoding: d, as: UTF8.self)
        return String(t.dropFirst().dropLast())
    }

    private static var files: [URL] = []

    static func write(_ lines: [String]) throws -> URL { try write(Data((lines.joined(separator: "\n") + "\n").utf8)) }

    static func write(_ data: Data) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("strip-test-\(UUID().uuidString).jsonl")
        try data.write(to: url)
        files.append(url)
        return url
    }

    /// The test files are made up and only needed for one test.
    static func removeFiles() {
        for file in files { try? FileManager.default.removeItem(at: file) }
        files = []
    }

    /// Plain grep-style count of the tool_use marker.
    static func plainCount(_ url: URL) throws -> Int {
        let s = String(decoding: try Data(contentsOf: url), as: UTF8.self)
        return s.components(separatedBy: "\"type\":\"tool_use\"").count - 1
    }
}
