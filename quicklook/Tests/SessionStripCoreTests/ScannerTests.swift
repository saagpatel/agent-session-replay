import XCTest
@testable import SessionStripCore

final class ScannerTests: XCTestCase {
    override func tearDown() { Synth.removeFiles() }

    func testCountsFailuresAndUnanswered() throws {
        let url = try Synth.write([
            "{\"type\":\"queue-operation\",\"timestamp\":\"\(Synth.ts(0))\"}",
            Synth.assistantCalls(["a", "b", "c"], at: 1),
            Synth.result("a", error: nil, at: 2),
            Synth.result("b", error: true, at: 3),
            Synth.assistantCalls(["d"], at: 4, text: "All done."),
            Synth.result("d", error: false, at: 65),
        ])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.kind, .claudeSession)
        XCTAssertEqual(s.callCount, 4)
        XCTAssertEqual(s.failedCount, 1)
        XCTAssertEqual(s.unansweredCount, 1)  // "c"
        XCTAssertEqual(s.calls, [0, 1, 2, 0])
        XCTAssertEqual(s.runLength, 65)
        XCTAssertEqual(s.lastMessage, "All done.")
        XCTAssertEqual(s.callCount, try Synth.plainCount(url))
    }

    func testResultKeyOrderAndTextInsideStringsDoNotMatter() throws {
        let url = try Synth.write([
            Synth.assistantCalls(["x1", "x2"], at: 0),
            Synth.result("x1", error: true, at: 1, keyOrderFlipped: true),
            Synth.result("x2", error: nil, at: 2, keyOrderFlipped: true),
        ])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.calls, [1, 0])
        // The escaped marker inside the result text is not an entry.
        XCTAssertEqual(s.callCount, try Synth.plainCount(url))
    }

    func testRepeatedEntriesAreCountedAsEntries() throws {
        let line = Synth.assistantCalls(["r1", "r2"], at: 1)
        let url = try Synth.write([line, Synth.result("r1", error: true, at: 2), line, Synth.result("r2", error: nil, at: 3)])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.callCount, 4)
        XCTAssertEqual(s.callCount, try Synth.plainCount(url))
        XCTAssertEqual(s.repeatedIDCount, 2)
        XCTAssertEqual(s.failedCount, 2)  // both entries with id r1
        XCTAssertEqual(s.unansweredCount, 0)
    }

    func testOnlyEntriesOfTheMessageAreCallsAndText() throws {
        let call = "{\"type\":\"tool_use\",\"id\":\"inner\"}", said = "{\"type\":\"text\",\"text\":\"inner\"}"
        let own = "{\"type\":\"tool_use\",\"id\":\"own\",\"input\":{\"content\":[\(call)],\"x\":\(call)}}"
        let url = try Synth.write([
            "{\"type\":\"assistant\",\"sessionId\":\"s\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"mine\"},\(own),[\(said)]]}}",
            "{\"type\":\"user\",\"sessionId\":\"s\",\"message\":{\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"own\",\"content\":[\(call),\(said)]}]},"
                + "\"toolUseResult\":{\"content\":[\(call)],\"message\":{\"content\":[\(call),{\"type\":\"tool_result\",\"tool_use_id\":\"own\",\"is_error\":true}]}}}",
        ])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.calls, [0])
        XCTAssertEqual(s.lastMessage, "mine")
    }

    func testSidechainTextIsNotTheLastMessage() throws {
        let url = try Synth.write([
            Synth.assistantCalls([], at: 1, text: "Main answer"),
            Synth.assistantCalls([], at: 2, text: "Helper chatter", sidechain: true),
        ])
        XCTAssertEqual(try SessionStrip.scan(fileAt: url).lastMessage, "Main answer")
    }

    func testAHelpersOwnFileShowsItsLastMessage() throws {
        let task = "{\"type\":\"user\",\"isSidechain\":true,\"agentId\":\"h1\",\"sessionId\":\"s1\",\"message\":{\"role\":\"user\",\"content\":\"Look around\"}}"
        let first = Synth.assistantCalls(["h"], at: 1, text: "Looking", sidechain: true)
        let last = Synth.assistantCalls([], at: 2, text: "Found it", sidechain: true)
        let scan = try SessionStrip.scan(fileAt: Synth.write([task, first, last]))
        XCTAssertEqual(scan.lastMessage, "Found it")
        XCTAssertFalse(scan.lastMessageIsAPIError)
        XCTAssertEqual(SessionSummary(scan: scan).lastMessage, "Found it")
        let error = last.replacingOccurrences(of: "\"sessionId\"", with: "\"isApiErrorMessage\":true,\"sessionId\"")
        XCTAssertTrue(try SessionStrip.scan(fileAt: Synth.write([task, first, error])).lastMessageIsAPIError)
    }

    func testHelperTextIsNotShownWhenTheMainThreadWroteNone() throws {
        let main = Synth.assistantCalls(["m"], at: 1)
        let helper = Synth.assistantCalls([], at: 2, text: "Helper chatter", sidechain: true)
        for lines in [[main, helper], [helper, main]] {
            XCTAssertNil(try SessionStrip.scan(fileAt: Synth.write(lines)).lastMessage)
        }
    }

    func testHelperTextIsNotShownWhenALineWasTooLongToRead() throws {
        let words = String(repeating: "m", count: 500)
        let main = Synth.assistantCalls([], at: 1, text: words)
        let helper = Synth.assistantCalls([], at: 2, text: "Helper chatter", sidechain: true)
        for lines in [[main, helper], [helper, main]] {
            for tooLong in [true, false] {
                let scanner = SessionScanner(maxLine: main.utf8.count - (tooLong ? 1 : 0))
                Data(lines.joined(separator: "\n").utf8).withUnsafeBytes { scanner.consume($0) }
                let scan = scanner.finish()
                XCTAssertEqual(scan.skippedOversizedLines, tooLong ? 1 : 0)
                XCTAssertEqual(scan.lastMessage, tooLong ? nil : words)
            }
        }
    }

    func testEscapesInLastMessage() throws {
        let url = try Synth.write([Synth.assistantCalls([], at: 1, text: "Line one\nsay \"hi\" \u{1F600} \\ done")])
        XCTAssertEqual(try SessionStrip.scan(fileAt: url).lastMessage, "Line one\nsay \"hi\" \u{1F600} \\ done")
    }

    func testChunkSizeDoesNotChangeTheResult() throws {
        var lines: [String] = []
        for i in 0..<40 {
            lines.append(Synth.assistantCalls(["id\(i)a", "id\(i)b"], at: i * 2, text: "msg \(i)"))
            lines.append(Synth.result("id\(i)a", error: i % 7 == 0 ? true : nil, at: i * 2 + 1))
        }
        let url = try Synth.write(lines)
        let data = try Data(contentsOf: url)
        let reference = try SessionStrip.scan(fileAt: url)
        for chunk in [1, 2, 7, 64, 1000] {
            let sc = SessionScanner()
            var off = 0
            while off < data.count {
                let n = min(chunk, data.count - off)
                data.withUnsafeBytes { sc.consume(UnsafeRawBufferPointer(rebasing: $0[off..<(off + n)])) }
                off += n
            }
            let s = sc.finish()
            XCTAssertEqual(s.calls, reference.calls, "chunk \(chunk)")
            XCTAssertEqual(s.lastMessage, reference.lastMessage)
            XCTAssertEqual(s.runLength, reference.runLength)
        }
    }

    func testALineOverTheLimitIsSkippedAndCountedWhereverItIsCut() throws {
        let long = Synth.assistantCalls(["long"], at: 1, text: String(repeating: "x", count: 500))
        let text = Data([Synth.assistantCalls(["a"], at: 0), long, Synth.assistantCalls(["b"], at: 2)].joined(separator: "\n").utf8)
        for chunk in [1, 100, long.utf8.count, text.count] {
            let scanner = SessionScanner(maxLine: long.utf8.count - 1)
            for start in stride(from: 0, to: text.count, by: chunk) {
                text[start..<min(start + chunk, text.count)].withUnsafeBytes { scanner.consume($0) }
            }
            let s = scanner.finish()
            XCTAssertEqual([s.callCount, s.skippedOversizedLines, s.missedLineCount, s.lineCount], [2, 1, 1, 3], "chunk \(chunk)")
        }
    }

    func testCutsNeverSplitACharacter() throws {
        for shift in 0..<4 {
            let words = String(repeating: "a", count: shift) + String(repeating: "\u{65E5}\u{1F600}", count: 600)
            let raw = Synth.assistantCalls([], at: 1).replacingOccurrences(of: "\"content\":[]", with: "\"content\":[{\"type\":\"text\",\"text\":\"\(words)\"}]")
            let s = try SessionStrip.scan(fileAt: try Synth.write([raw, words]))
            let message = try XCTUnwrap(s.lastMessage)
            XCTAssertTrue(message.hasSuffix("\u{2026}") && words.hasPrefix(message.dropLast()), "shift \(shift)")
            XCTAssertTrue(s.headLines.count == 2 && !s.headLines.joined().contains("\u{FFFD}"), "shift \(shift)")
        }
    }

    func testACutBetweenTheHalvesOfAnEscapedCharacterLeavesNoHalf() throws {
        for shift in 0..<12 {
            let words = String(repeating: "a", count: shift) + String(repeating: "\\ud83d\\ude00", count: 400)
            let raw = Synth.assistantCalls([], at: 1).replacingOccurrences(of: "\"content\":[]", with: "\"content\":[{\"type\":\"text\",\"text\":\"\(words)\"}]")
            let message = try XCTUnwrap(try SessionStrip.scan(fileAt: Synth.write([raw])).lastMessage)
            XCTAssertTrue(message.hasSuffix("\u{1F600}\u{2026}") && !message.contains("\u{FFFD}"), "shift \(shift)")
        }
    }

    func testAnAPIErrorIsMarkedAsOne() throws {
        let error = Synth.assistantCalls([], at: 2, text: "API Error: 529").replacingOccurrences(of: "\"sessionId\"", with: "\"isApiErrorMessage\":true,\"sessionId\"")
        let first = Synth.assistantCalls([], at: 1, text: "Hello")
        XCTAssertTrue(try SessionStrip.scan(fileAt: Synth.write([first, error])).lastMessageIsAPIError)
        XCTAssertFalse(try SessionStrip.scan(fileAt: Synth.write([error, first])).lastMessageIsAPIError)
    }

    func testTruncatedLastLineIsNotAnError() throws {
        let url = try Synth.write([Synth.assistantCalls(["t1"], at: 1), String(Synth.assistantCalls(["t2"], at: 2).prefix(60))])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.kind, .claudeSession)
        XCTAssertEqual(s.callCount, 1)
        XCTAssertEqual(s.unreadableLineCount, 1)
    }

    // MARK: other files

    func testOtherJSONLShowsHeadLines() throws {
        let url = try Synth.write(["{\"a\":1}", "{\"b\":[1,2,3]}", "not json at all"])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.kind, .otherJSONL)
        XCTAssertEqual(s.headLines.count, 3)
        XCTAssertEqual(s.callCount, 0)
    }

    func testCodexRolloutIsNamedAsSuch() throws {
        let url = try Synth.write([
            "{\"timestamp\":\"\(Synth.ts(0))\",\"type\":\"session_meta\",\"payload\":{\"id\":\"x\"}}",
            "{\"timestamp\":\"\(Synth.ts(1))\",\"type\":\"response_item\",\"payload\":{\"type\":\"function_call\",\"call_id\":\"c1\"}}",
        ])
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.kind, .codexRollout)
        XCTAssertEqual(s.callCount, 0)
    }

    func testEmptyAndBinaryFilesDoNotCrash() throws {
        let empty = try Synth.write(Data())
        XCTAssertEqual(try SessionStrip.scan(fileAt: empty).kind, .empty)
        let bin = try Synth.write(Data((0..<5000).map { UInt8(truncatingIfNeeded: $0 &* 31) }))
        let s = try SessionStrip.scan(fileAt: bin)
        XCTAssertEqual(s.kind, .otherJSONL)
    }

    func testMissingFileThrows() {
        XCTAssertThrowsError(try SessionStrip.scan(fileAt: URL(fileURLWithPath: "/nonexistent/none.jsonl")))
    }

    func testDeeplyNestedLineIsRejectedNotCrashed() throws {
        let deep = String(repeating: "[", count: 5000) + String(repeating: "]", count: 5000)
        let s = try SessionStrip.scan(fileAt: try Synth.write(["{\"x\":\(deep)}", Synth.assistantCalls(["ok"], at: 1)]))
        XCTAssertEqual(s.callCount, 1)
        XCTAssertEqual(s.unreadableLineCount, 1)
    }

    func testLargeFileStreams() throws {
        var lines: [String] = []
        let filler = String(repeating: "x", count: 4000)
        for i in 0..<6000 {
            lines.append(Synth.assistantCalls(["big\(i)"], at: i))
            lines.append("{\"type\":\"user\",\"sessionId\":\"s\",\"timestamp\":\"\(Synth.ts(i))\",\"message\":{\"content\":[{\"tool_use_id\":\"big\(i)\",\"type\":\"tool_result\",\"content\":\"\(filler)\"\(i % 1000 == 0 ? ",\"is_error\":true" : "")}]}}")
        }
        let url = try Synth.write(lines)
        let s = try SessionStrip.scan(fileAt: url)
        XCTAssertEqual(s.callCount, 6000)
        XCTAssertEqual(s.failedCount, 6)
        XCTAssertEqual(s.callCount, try Synth.plainCount(url))
    }
}
