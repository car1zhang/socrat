import XCTest
@testable import Socrat

// Decodes each fixture's `{ok, data}` envelope into the DTOs Models.swift
// defines and asserts on a handful of meaningful fields per fixture — not a
// full field-by-field dump, just enough to catch a key rename, a wrong
// Optional, or a wrong enum raw value. Bundle(for:) resolves fixtures from
// the SocratTests bundle: project.yml lists SocratTests/Fixtures as its own
// source entry with `buildPhase: resources`.

private struct Envelope<T: Decodable>: Decodable {
    let ok: Bool
    let data: T
}

final class DecodeTests: XCTestCase {
    private let decoder = JSONDecoder()

    private func loadData(_ name: String) throws -> Data {
        guard let url = Bundle(for: DecodeTests.self).url(forResource: name, withExtension: "json") else {
            XCTFail("missing fixture \(name).json in test bundle")
            throw SocratError.message("missing fixture \(name).json")
        }
        return try Data(contentsOf: url)
    }

    private func loadEnvelope<T: Decodable>(_ name: String, as type: T.Type) throws -> Envelope<T> {
        try decoder.decode(Envelope<T>.self, from: try loadData(name))
    }

    // MARK: - courses.json → [CourseListItem]

    func testDecodeCourseListItems() throws {
        let envelope = try loadEnvelope("courses", as: [CourseListItem].self)
        XCTAssertTrue(envelope.ok)
        XCTAssertEqual(envelope.data.count, 1)

        let course = try XCTUnwrap(envelope.data.first)
        XCTAssertEqual(course.id, "seed0001")
        XCTAssertEqual(course.topic, "How RTP delivers real-time audio")
        XCTAssertEqual(course.status, .ready)
        XCTAssertNil(course.rejectionReason)
        XCTAssertEqual(course.nodeCount, 9)
        XCTAssertEqual(course.solvedCount, 4)
        XCTAssertEqual(course.revealedCount, 1)
        XCTAssertEqual(course.costUsd, 3.07976, accuracy: 1e-9)
        // progress = (solved + revealed) / nodeCount = 5/9
        XCTAssertEqual(course.progress, 5.0 / 9.0, accuracy: 1e-9)
    }

    // MARK: - course-detail.json → CourseDetail

    func testDecodeCourseDetail() throws {
        let envelope = try loadEnvelope("course-detail", as: CourseDetail.self)
        XCTAssertTrue(envelope.ok)
        let detail = envelope.data

        XCTAssertEqual(detail.course.id, "seed0001")
        XCTAssertEqual(detail.course.status, .ready)
        XCTAssertNil(detail.course.architectConfig)
        XCTAssertEqual(detail.course.edges.count, 11)
        XCTAssertEqual(detail.course.reference.count, 1)
        XCTAssertEqual(detail.course.reference[0].type, .url)

        XCTAssertEqual(detail.nodes.count, 9)
        XCTAssertNil(detail.activeJob)
        XCTAssertEqual(detail.costUsd, 3.07976, accuracy: 1e-9)
        XCTAssertEqual(detail.costBreakdown.perNode.count, 9)
        let lateNode = try XCTUnwrap(detail.costBreakdown.perNode["seed-late"])
        XCTAssertEqual(lateNode.architectUsd, 0.7325, accuracy: 1e-9)

        let consolidation = try XCTUnwrap(detail.nodes.first { $0.id == "seed-consol" })
        XCTAssertEqual(consolidation.kind, .consolidation)
        XCTAssertNotNil(consolidation.solution)
        XCTAssertEqual(consolidation.status, .unvisited)
        // Consolidation nodes are always unlocked regardless of status.
        XCTAssertTrue(consolidation.isUnlocked)

        let lockedConcept = try XCTUnwrap(detail.nodes.first { $0.id == "seed-clock" })
        XCTAssertEqual(lockedConcept.kind, .concept)
        XCTAssertEqual(lockedConcept.status, .unvisited)
        XCTAssertNil(lockedConcept.solution)
        XCTAssertFalse(lockedConcept.isUnlocked)

        let insertedNode = try XCTUnwrap(detail.nodes.first { $0.id == "seed-deadline" })
        XCTAssertEqual(insertedNode.insertedBy, "seed-late")

        let reposedNode = try XCTUnwrap(detail.nodes.first { $0.id == "seed-late" })
        XCTAssertEqual(reposedNode.decompositionState, .reposed)

        let lockedDiagramsNode = try XCTUnwrap(detail.nodes.first { $0.id == "seed-jitter" })
        XCTAssertTrue(lockedDiagramsNode.hasLockedSolutionDiagrams)
        XCTAssertEqual(lockedDiagramsNode.problemDiagrams.count, 2)
        XCTAssertEqual(lockedDiagramsNode.solutionDiagrams.count, 0)
    }

    // MARK: - node-detail.json → NodeDetail (concept node, chat with a branch)

    func testDecodeNodeDetailConcept() throws {
        let envelope = try loadEnvelope("node-detail", as: NodeDetail.self)
        XCTAssertTrue(envelope.ok)
        let detail = envelope.data

        XCTAssertEqual(detail.node.id, "seed-jitter")
        XCTAssertEqual(detail.node.status, .inProgress)
        XCTAssertFalse(detail.decompositionPending)
        XCTAssertEqual(detail.cost.judgeUsd, 0.02295, accuracy: 1e-9)

        XCTAssertEqual(detail.chat.nodeId, "seed-jitter")
        XCTAssertEqual(detail.chat.turns.count, 4)
        XCTAssertEqual(detail.chat.activeId, "23139de4")

        // activePath walks parent links from activeId, so the abandoned
        // branch (turn "c6010a47", also parented under "3f93d913") is
        // excluded even though it's in `turns`.
        let path = detail.chat.activePath
        XCTAssertEqual(path.map(\.id), ["3f93d913", "66d72ec0", "23139de4"])

        let judgeTurn = try XCTUnwrap(detail.chat.turns.first { $0.id == "66d72ec0" })
        XCTAssertEqual(judgeTurn.role, .judge)
        XCTAssertEqual(judgeTurn.verdict, .notQuite)
        XCTAssertEqual(judgeTurn.diagrams.count, 1)
        XCTAssertEqual(judgeTurn.citations.count, 1)
        XCTAssertEqual(judgeTurn.citations[0].title, "RFC 3550 — RTP: A Transport Protocol for Real-Time Applications")
        XCTAssertEqual(judgeTurn.model, "claude-sonnet-5")
        XCTAssertEqual(judgeTurn.usage?.inputTokens, 1800)
        XCTAssertEqual(shortModel(judgeTurn.model), "sonnet")

        let userTurn = try XCTUnwrap(detail.chat.turns.first { $0.id == "3f93d913" })
        XCTAssertEqual(userTurn.role, .user)
        XCTAssertNil(userTurn.verdict)
        XCTAssertNil(userTurn.usage)
        XCTAssertNil(userTurn.model)
        XCTAssertNil(userTurn.parentId)
    }

    // MARK: - node-detail-consolidation.json → NodeDetail (consolidation node, no chat)

    func testDecodeNodeDetailConsolidation() throws {
        let envelope = try loadEnvelope("node-detail-consolidation", as: NodeDetail.self)
        XCTAssertTrue(envelope.ok)
        let detail = envelope.data

        XCTAssertEqual(detail.node.id, "seed-consol")
        XCTAssertEqual(detail.node.kind, .consolidation)
        XCTAssertNotNil(detail.node.solution)
        XCTAssertTrue(detail.node.problem.isEmpty)

        XCTAssertTrue(detail.chat.turns.isEmpty)
        XCTAssertNil(detail.chat.activeId)
        XCTAssertTrue(detail.chat.activePath.isEmpty)

        XCTAssertEqual(detail.cost.judgeUsd, 0, accuracy: 1e-9)
        XCTAssertEqual(detail.cost.architectUsd, 0, accuracy: 1e-9)
        XCTAssertEqual(detail.cost.totalUsd, 0, accuracy: 1e-9)
    }

    // MARK: - judge-done-frame.json → {type:"done", data: JudgeTurnResponse}

    private struct DoneFrame: Decodable {
        let type: String
        let data: JudgeTurnResponse
    }

    func testDecodeJudgeDoneFrame() throws {
        let frame = try decoder.decode(DoneFrame.self, from: try loadData("judge-done-frame"))
        XCTAssertEqual(frame.type, "done")

        let response = frame.data
        XCTAssertEqual(response.turns.count, 2)
        XCTAssertEqual(response.activeId, "66d72ec0")
        XCTAssertEqual(response.node.id, "seed-jitter")
        XCTAssertEqual(response.node.status, .inProgress)

        let judgeTurn = try XCTUnwrap(response.turns.first { $0.role == .judge })
        XCTAssertEqual(judgeTurn.verdict, .notQuite)
        XCTAssertEqual(judgeTurn.citations.count, 1)
    }
}
