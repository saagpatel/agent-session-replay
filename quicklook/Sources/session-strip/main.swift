import Foundation
#if canImport(SessionStripCore)
import SessionStripCore
#endif

// Prints counts for one file, one line of text:
// calls=N failures=N unanswered=N repeated=N length_s=N kind=K seconds=N
let args = CommandLine.arguments.dropFirst()
guard args.count == 1, let path = args.first else {
    FileHandle.standardError.write(Data("usage: session-strip FILE.jsonl\n".utf8))
    exit(2)
}
let t0 = DispatchTime.now().uptimeNanoseconds
do {
    let scan = try SessionStrip.scan(fileAt: URL(fileURLWithPath: path))
    let secs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e9
    let kind: String
    switch scan.kind {
    case .claudeSession: kind = "claude-session"
    case .codexRollout: kind = "codex-rollout"
    case .otherJSONL: kind = "other-jsonl"
    case .empty: kind = "empty"
    }
    let length = scan.runLength.map { String(Int($0.rounded())) } ?? "none"
    print("calls=\(scan.callCount) failures=\(scan.failedCount) unanswered=\(scan.unansweredCount) repeated=\(scan.repeatedIDCount) length_s=\(length) kind=\(kind) seconds=\(String(format: "%.3f", secs))")
} catch {
    FileHandle.standardError.write(Data("cannot read file\n".utf8))
    exit(1)
}
