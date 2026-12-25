import XCTest
@testable import SessionStripCore

final class SummaryTests: XCTestCase {
    override func tearDown() { Synth.removeFiles() }

    func testOtherFilesAreNamedAsWhatTheyAre() throws {
        let other = try SessionStrip.scan(fileAt: Synth.write(["{\"a\":1}", "not json"]))
        XCTAssertTrue(SessionSummary(scan: other).headline.contains("not a saved Claude Code session"))
        let codex = try SessionStrip.scan(fileAt: Synth.write(["{\"type\":\"session_meta\",\"payload\":{\"id\":\"x\"}}"]))
        XCTAssertTrue(SessionSummary(scan: codex).headline.contains("Codex rollout"))
    }

    func testWordsAndZoneAreNamed() throws {
        let url = try Synth.write([
            Synth.assistantCalls(["a", "b"], at: 0), Synth.result("a", error: true, at: 5), Synth.assistantCalls([], at: 3725, text: "Bye"),
        ])
        let s = try SessionStrip.scan(fileAt: url)
        let la = TimeZone(identifier: "America/Los_Angeles")!
        let sum = SessionSummary(scan: s, timeZone: la)
        XCTAssertEqual(sum.headline, "2 tool calls in this session.")
        XCTAssertTrue(sum.details.contains("1 call failed (red)."))
        XCTAssertTrue(sum.details.contains("1 call had no result in the file (hollow, not red)."))
        XCTAssertTrue(sum.details.contains("Run length: 1 h 2 min."))
        XCTAssertTrue(sum.details.joined().contains("PST"))
        XCTAssertTrue(sum.accessibilityLabel.contains("failed"))
        let utc = SessionSummary(scan: s, timeZone: TimeZone(identifier: "UTC")!)
        XCTAssertTrue(utc.details.joined().contains("GMT"))  // the name macOS gives this zone
    }

    func testDurations() {
        XCTAssertEqual(SessionSummary.duration(0.2), "under one second")
        XCTAssertEqual(SessionSummary.duration(42), "42 seconds")
        XCTAssertEqual(SessionSummary.duration(125), "2 min 5 s")
        XCTAssertEqual(SessionSummary.duration(3 * 86400 + 7200), "3 days 2 h")
    }
}

final class LayoutTests: XCTestCase {
    func testFewCallsGetOneSlotEach() {
        XCTAssertEqual(StripLayout.slotCount(callCount: 10, width: 700), 10)
    }

    func testEveryFailureSurvivesMerging() {
        var calls = [UInt8](repeating: 0, count: 20_000)
        let failures = [0, 1, 4999, 5000, 12345, 19999]
        for f in failures { calls[f] = CallState.failed.rawValue }
        calls[777] = CallState.unanswered.rawValue
        let slots = StripLayout.slotCount(callCount: calls.count, width: 700)
        XCTAssertLessThan(slots, 300)
        let bins = StripLayout.bins(calls: calls, slots: slots)
        XCTAssertEqual(bins.reduce(0) { $0 + $1.total }, calls.count)
        XCTAssertEqual(bins.reduce(0) { $0 + $1.failed }, failures.count)
        // About 70 calls share a slot, so the two pairs of neighbours turn one slot red each.
        XCTAssertEqual(bins.filter { $0.failed > 0 }.count, 4)
        XCTAssertEqual(bins.reduce(0) { $0 + $1.unanswered }, 1)
    }

    func testNoSlotsForNoCalls() {
        XCTAssertEqual(StripLayout.slotCount(callCount: 0, width: 700), 0)
        XCTAssertTrue(StripLayout.bins(calls: [], slots: 5).isEmpty)
    }
}
