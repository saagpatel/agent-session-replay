import AppKit
import XCTest
import SessionStripCore
@testable import SessionStripUI

/// Draws the preview view. Set SESSION_STRIP_PICTURES to a folder to keep the pictures.
final class RenderTests: XCTestCase {
    func session(calls: Int, failEvery: Int, noResult: Set<Int> = []) -> SessionScan {
        var s = SessionScan()
        s.kind = .claudeSession
        s.calls = (0..<calls).map { noResult.contains($0) ? 2 : ($0 % failEvery == failEvery - 1 ? 1 : 0) }
        s.failedCount = s.calls.filter { $0 == 1 }.count
        s.unansweredCount = s.calls.filter { $0 == 2 }.count
        s.firstTime = Date(timeIntervalSince1970: 1_800_000_000)
        s.lastTime = Date(timeIntervalSince1970: 1_800_000_000 + 2 * 3600 + 14 * 60)
        s.lastMessage = "All 41 checks pass. I left the two flaky tests alone and noted them in the change log."
        return s
    }

    @MainActor
    func render(_ scan: SessionScan, name: String, dark: Bool) throws {
        let tz = TimeZone(identifier: "America/Los_Angeles")!
        let v = PreviewContentView(fileName: "example-session.jsonl", scan: scan, timeZone: tz, drawBackground: true)
        v.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        v.layoutSubtreeIfNeeded()
        let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds)!
        NSAppearance.current = v.effectiveAppearance
        v.cacheDisplay(in: v.bounds, to: rep)
        let png = rep.representation(using: .png, properties: [:])!
        XCTAssertGreaterThan(png.count, 5000)
        if let folder = ProcessInfo.processInfo.environment["SESSION_STRIP_PICTURES"] {
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name)-\(dark ? "dark" : "light").png"))
        }
    }

    @MainActor
    func testRenderSessionLightAndDark() throws {
        let scan = session(calls: 38, failEvery: 9, noResult: [37])
        for dark in [false, true] { try render(scan, name: "session-small", dark: dark) }
    }

    @MainActor
    func testRenderThousandsOfCalls() throws {
        let scan = session(calls: 4200, failEvery: 700, noResult: [4199, 2100])
        for dark in [false, true] { try render(scan, name: "session-thousands", dark: dark) }
    }

    @MainActor
    func testRenderJustBelowTheMergePoint() throws {
        try render(session(calls: 230, failEvery: 40, noResult: [100, 101, 229]), name: "session-230", dark: false)
    }

    @MainActor
    func testRenderNotASession() throws {
        var s = SessionScan()
        s.kind = .otherJSONL
        s.lineCount = 3
        s.headLines = ["{\"name\":\"row one\",\"value\":1}", "{\"name\":\"row two\",\"value\":2}", "{\"name\":\"row three\",\"value\":3}"]
        for dark in [false, true] { try render(s, name: "not-a-session", dark: dark) }
    }

    @MainActor
    func testStripAccessibility() {
        let v = PreviewContentView(fileName: "x.jsonl", scan: session(calls: 5, failEvery: 2))
        func find(_ view: NSView) -> StripView? {
            if let s = view as? StripView { return s }
            for c in view.subviews { if let s = find(c) { return s } }
            return nil
        }
        let strip = find(v)
        XCTAssertNotNil(strip)
        XCTAssertTrue(strip!.isAccessibilityElement())
        XCTAssertTrue((strip!.accessibilityLabel() ?? "").contains("5 tool calls"))
    }
}
