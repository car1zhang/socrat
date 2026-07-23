import XCTest
@testable import Socrat

// Drives JudgeStreamParser directly — no networking, no APIClient. The
// parser's documented contract (APIClient.swift, above JudgeStreamParser):
//
//  · Frames are one or more `data: <json>` lines terminated by a blank line.
//  · `:`-prefixed lines are comments/heartbeats, never data.
//  · Lines that are neither blank, a comment, nor `data:`-prefixed
//    (event:/id:/retry:/anything else) are ignored per the SSE spec.
//  · Multiple `data:` lines within one frame are concatenated with NO
//    separator (`dataLines.joined()`) — the writer may split one JSON
//    string across several `data:` lines without an embedded newline.
//  · A frame whose accumulated payload fails to decode as `RawFrame`, or
//    whose `type`-specific payload field is missing/null, is skipped
//    (`parse` returns nil) rather than throwing — "skip, wait for the
//    terminal one".
//  · The exception is a `done` frame: it IS the terminal one, so a payload
//    that won't decode surfaces as `.malformedDone` carrying the key path
//    rather than being skipped.
final class JudgeStreamParserTests: XCTestCase {
    // MARK: - fixture JSON builders

    /// A minimal-but-complete `PublicNode` JSON object.
    private func nodeJSON(id: String = "n1") -> String {
        """
        {"id":"\(id)","kind":"concept","name":"N","problem":"P","solution":null,\
        "status":"in_progress","recommendedOrder":1,"judgeConfig":null,"diagrams":[],\
        "insertedBy":null,"decompositionState":null,"hasLockedSolutionDiagrams":false,\
        "createdAt":"2026-07-23T00:00:00.000Z"}
        """
    }

    /// A minimal `ChatTurn` JSON object.
    private func turnJSON(id: String, role: String = "judge", verdict: String? = "correct") -> String {
        let verdictJSON = verdict.map { "\"\($0)\"" } ?? "null"
        return """
        {"id":"\(id)","parentId":null,"role":"\(role)","content":"hi","verdict":\(verdictJSON),\
        "diagrams":[],"citations":[],"usage":null,"model":null,\
        "createdAt":"2026-07-23T00:00:00.000Z"}
        """
    }

    /// A complete `JudgeTurnResponse` JSON object — the payload of a `done` frame.
    private func doneDataJSON(turnId: String = "t1", nodeId: String = "n1") -> String {
        "{\"turns\":[\(turnJSON(id: turnId))],\"node\":\(nodeJSON(id: nodeId)),\"activeId\":\"\(turnId)\"}"
    }

    private func deltaFrameText(_ text: String) -> String {
        "data: {\"type\":\"delta\",\"text\":\"\(text)\"}\n\n"
    }

    private func doneFrameText(turnId: String = "t1", nodeId: String = "n1") -> String {
        "data: {\"type\":\"done\",\"data\":\(doneDataJSON(turnId: turnId, nodeId: nodeId))}\n\n"
    }

    private func errorFrameText(_ message: String) -> String {
        "data: {\"type\":\"error\",\"error\":\"\(message)\"}\n\n"
    }

    // MARK: (a) whole frames in one chunk

    func testWholeDeltaFrameInOneChunk() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: deltaFrameText("hello"))
        XCTAssertEqual(frames, [.delta("hello")])
    }

    func testWholeDoneFrameInOneChunk() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: doneFrameText())
        XCTAssertEqual(frames.count, 1)
        guard case .done(let response)? = frames.first else {
            return XCTFail("expected a .done frame, got \(frames)")
        }
        XCTAssertEqual(response.activeId, "t1")
        XCTAssertEqual(response.turns.map(\.id), ["t1"])
        XCTAssertEqual(response.node.id, "n1")
    }

    // MARK: (b) a frame split across arbitrary chunk boundaries, mid-JSON and mid-"data:" prefix

    func testFrameSplitAcrossArbitraryChunkBoundaries() {
        let full = doneFrameText(turnId: "split-1", nodeId: "split-node")
        // Cut points chosen to land: inside the "data:" prefix itself,
        // mid-JSON object, and mid-string-literal — none aligned to line
        // boundaries.
        let cutPoints = [2, 3, 4, 5, 6, 40, 90, 140, full.count - 3, full.count - 1]
            .filter { $0 > 0 && $0 < full.count }
            .sorted()

        var parser = JudgeStreamParser()
        var allFrames: [JudgeStreamParser.Frame] = []
        var cursor = full.startIndex
        for cut in cutPoints {
            let target = full.index(full.startIndex, offsetBy: cut)
            guard target > cursor else { continue }
            let piece = String(full[cursor..<target])
            allFrames.append(contentsOf: parser.feed(chunk: piece))
            cursor = target
        }
        if cursor < full.endIndex {
            allFrames.append(contentsOf: parser.feed(chunk: String(full[cursor...])))
        }

        XCTAssertEqual(allFrames.count, 1)
        guard case .done(let response)? = allFrames.first else {
            return XCTFail("expected a .done frame, got \(allFrames)")
        }
        XCTAssertEqual(response.activeId, "split-1")
        XCTAssertEqual(response.node.id, "split-node")
    }

    func testFrameSplitByteAtATime() {
        let full = doneFrameText(turnId: "byte-1", nodeId: "byte-node")
        var parser = JudgeStreamParser()
        var frames: [JudgeStreamParser.Frame] = []
        for ch in full {
            frames.append(contentsOf: parser.feed(chunk: String(ch)))
        }
        XCTAssertEqual(frames.count, 1)
        guard case .done(let response)? = frames.first else {
            return XCTFail("expected a .done frame, got \(frames)")
        }
        XCTAssertEqual(response.activeId, "byte-1")
    }

    /// One `data:` line's value split so the split falls exactly between
    /// "data:" and its value, i.e. the parser sees "dat" then "a: {...".
    func testSplitMidDataPrefix() {
        let line = "data: {\"type\":\"delta\",\"text\":\"x\"}\n\n"
        let firstHalf = String(line.prefix(3)) // "dat"
        let secondHalf = String(line.dropFirst(3)) // "a: {...}\n\n"

        var parser = JudgeStreamParser()
        var frames = parser.feed(chunk: firstHalf)
        XCTAssertTrue(frames.isEmpty)
        frames.append(contentsOf: parser.feed(chunk: secondHalf))
        XCTAssertEqual(frames, [.delta("x")])
    }

    // MARK: (c) `: ping` comment lines and blank lines ignored

    func testPingCommentLineIsIgnored() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: ": ping\n\n")
        XCTAssertTrue(frames.isEmpty, "a bare comment frame must not surface as a Frame")

        // The parser must still work normally afterwards — no leftover state.
        let next = parser.feed(chunk: deltaFrameText("after-ping"))
        XCTAssertEqual(next, [.delta("after-ping")])
    }

    func testConsecutiveBlankLinesProduceNoFrames() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: "\n\n\n\n")
        XCTAssertTrue(frames.isEmpty)
    }

    func testCommentInterleavedWithDataLinesIsSkippedNotConcatenated() {
        // ": keep-alive" between two `data:` lines of the same frame must
        // not contribute to the joined payload.
        let chunk = "data: {\"type\":\"delta\",\n: keep-alive\ndata: \"text\":\"ok\"}\n\n"
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: chunk)
        XCTAssertEqual(frames, [.delta("ok")])
    }

    // MARK: (d) delta then done sequence yields both frames in order

    func testDeltaThenDoneSequenceInOrder() {
        var parser = JudgeStreamParser()
        var frames: [JudgeStreamParser.Frame] = []
        frames.append(contentsOf: parser.feed(chunk: deltaFrameText("partial one")))
        frames.append(contentsOf: parser.feed(chunk: deltaFrameText("partial two")))
        frames.append(contentsOf: parser.feed(chunk: doneFrameText(turnId: "final")))

        XCTAssertEqual(frames.count, 3)
        XCTAssertEqual(frames[0], .delta("partial one"))
        XCTAssertEqual(frames[1], .delta("partial two"))
        guard case .done(let response) = frames[2] else {
            return XCTFail("expected the third frame to be .done, got \(frames[2])")
        }
        XCTAssertEqual(response.activeId, "final")
    }

    // MARK: (e) error frame surfaces as its Frame case

    func testErrorFrameSurfacesAsErrorCase() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: errorFrameText("the judge turn failed"))
        XCTAssertEqual(frames, [.error("the judge turn failed")])
    }

    // MARK: (f) garbage / non-JSON payload handling

    /// Documented behavior: `parse` decodes with `try?` and returns nil on
    /// failure — the frame is silently skipped, not thrown or surfaced.
    func testGarbageJSONPayloadIsSilentlySkipped() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: "data: this is not json at all\n\n")
        XCTAssertTrue(frames.isEmpty)

        // Parser state must be clean — a valid frame right after still parses.
        let next = parser.feed(chunk: deltaFrameText("recovered"))
        XCTAssertEqual(next, [.delta("recovered")])
    }

    /// A `delta` frame decodes fine as `RawFrame` but is missing the `text`
    /// field the `.delta` case requires — `parse` returns nil for it too.
    func testDeltaFrameMissingTextFieldIsSkipped() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: "data: {\"type\":\"delta\"}\n\n")
        XCTAssertTrue(frames.isEmpty)
    }

    /// A `done` frame whose payload is structurally wrong must NOT be
    /// skipped — the turn is committed server-side, and skipping it would
    /// later be misreported as a dropped connection. The reported detail
    /// names the key path that failed.
    func testDoneFrameWithUndecodableDataSurfacesAsMalformedDone() {
        var parser = JudgeStreamParser()
        // `node.status` is a String on the wire; a number can't decode.
        let broken = doneDataJSON().replacingOccurrences(
            of: "\"status\":\"in_progress\"", with: "\"status\":7")
        let frames = parser.feed(chunk: "data: {\"type\":\"done\",\"data\":\(broken)}\n\n")

        XCTAssertEqual(frames.count, 1)
        guard case .malformedDone(let detail)? = frames.first else {
            return XCTFail("expected a .malformedDone frame, got \(frames)")
        }
        XCTAssertTrue(detail.contains("node.status"), "detail should name the key path: \(detail)")
    }

    /// A `done` frame with no `data` key at all — no DecodingError to report,
    /// but still terminal, so it surfaces rather than being skipped.
    func testDoneFrameMissingDataSurfacesAsMalformedDone() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: "data: {\"type\":\"done\"}\n\n")
        XCTAssertEqual(frames, [.malformedDone("the done frame carried no data")])
    }

    /// An unrecognized `type` value falls through the switch's `default`
    /// and is skipped.
    func testUnknownFrameTypeIsSkipped() {
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: "data: {\"type\":\"heartbeat\"}\n\n")
        XCTAssertTrue(frames.isEmpty)
    }

    /// An empty accumulated payload (a blank line with no preceding `data:`
    /// lines at all) never reaches `parse` — `feed(line:)` guards on
    /// `!payload.isEmpty` first.
    func testEmptyPayloadNeverReachesParse() {
        var parser = JudgeStreamParser()
        let frame = parser.feed(line: "")
        XCTAssertNil(frame)
    }

    // MARK: (g) multiple frames in a single chunk

    func testMultipleFramesInASingleChunk() {
        let chunk = deltaFrameText("one") + deltaFrameText("two") + doneFrameText(turnId: "three")
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: chunk)

        XCTAssertEqual(frames.count, 3)
        XCTAssertEqual(frames[0], .delta("one"))
        XCTAssertEqual(frames[1], .delta("two"))
        guard case .done(let response) = frames[2] else {
            return XCTFail("expected the third frame to be .done, got \(frames[2])")
        }
        XCTAssertEqual(response.activeId, "three")
    }

    /// CRLF line endings (a proxy in the middle, not the server itself) must
    /// still be tolerated per `feed(line:)`'s explicit `\r`-stripping.
    func testCRLFLineEndingsAreTolerated() {
        let chunk = "data: {\"type\":\"delta\",\"text\":\"crlf\"}\r\n\r\n"
        var parser = JudgeStreamParser()
        let frames = parser.feed(chunk: chunk)
        XCTAssertEqual(frames, [.delta("crlf")])
    }
}
