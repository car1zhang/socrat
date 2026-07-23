import XCTest
@testable import Socrat

// Parity between the Swift DagLayout port and the web implementation
// (apps/web/lib/dagLayout.ts), against two golden files produced by running
// the actual TS code:
//   - dag-layout-input.json / dag-layout.json — the seed course
//   - dag-layout-parity-cases.json / dag-layout-parity-expected.json — 12
//     adversarial cases (empty graph, cycles, dangling/duplicate edges,
//     null/tied recommendedOrder, fractional coordinates)
// Geometry must agree within 0.001; svg path strings must match exactly
// (the TS emits them with a fixed format, and the port mirrors it).

private let tolerance = 0.001

/// One expected laid-out node, in the shape both golden files reduce to.
private struct ExpectedNode: Decodable {
    let id: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let layer: Int
}

/// One expected laid-out edge — `path` is the SVG `d` attribute the TS emits.
private struct ExpectedEdge: Decodable {
    let fromId: String
    let toId: String
    let path: String
}

/// dag-layout.json: the TS output embeds the full node object; the Swift
/// LaidNode deliberately carries only the id, so this reduces to
/// ExpectedNode.
private struct SeedExpected: Decodable {
    struct Node: Decodable {
        struct Inner: Decodable { let id: String }
        let node: Inner
        let x: Double
        let y: Double
        let w: Double
        let h: Double
        let layer: Int

        var expected: ExpectedNode {
            ExpectedNode(id: node.id, x: x, y: y, w: w, h: h, layer: layer)
        }
    }
    let nodes: [Node]
    let edges: [ExpectedEdge]
    let width: Double
    let height: Double
}

/// dag-layout-parity-cases.json / -expected.json entries.
private struct ParityCase: Decodable {
    let name: String
    let nodes: [DagNodeInput]
    let edges: [Edge]
}

private struct ParityExpected: Decodable {
    let name: String
    let width: Double
    let height: Double
    let nodes: [ExpectedNode]
    let edges: [ExpectedEdge]
}

final class DagLayoutParityTests: XCTestCase {
    private let decoder = JSONDecoder()

    private func load<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        guard
            let url = Bundle(for: DagLayoutParityTests.self)
                .url(forResource: name, withExtension: "json")
        else {
            XCTFail("missing fixture \(name).json in test bundle")
            throw SocratError.message("missing fixture \(name).json")
        }
        return try decoder.decode(T.self, from: try Data(contentsOf: url))
    }

    // MARK: - seed course

    func testSeedCourseLayoutMatchesWeb() throws {
        struct Input: Decodable {
            let nodes: [DagNodeInput]
            let edges: [Edge]
        }
        let input = try load("dag-layout-input", as: Input.self)
        let expected = try load("dag-layout", as: SeedExpected.self)

        let layout = layoutDag(nodes: input.nodes, edges: input.edges)

        assertMatches(
            layout,
            expectedNodes: expected.nodes.map(\.expected),
            expectedEdges: expected.edges,
            expectedWidth: expected.width,
            expectedHeight: expected.height,
            label: "seed course"
        )
    }

    // MARK: - adversarial cases

    func testAdversarialCasesMatchWeb() throws {
        let cases = try load("dag-layout-parity-cases", as: [ParityCase].self)
        let expectations = try load("dag-layout-parity-expected", as: [ParityExpected].self)
        XCTAssertEqual(cases.count, expectations.count, "cases and golden file out of sync")
        XCTAssertFalse(cases.isEmpty)

        let expectedByName = Dictionary(
            uniqueKeysWithValues: expectations.map { ($0.name, $0) })

        for parityCase in cases {
            guard let expected = expectedByName[parityCase.name] else {
                XCTFail("no golden output for case \(parityCase.name)")
                continue
            }
            let layout = layoutDag(nodes: parityCase.nodes, edges: parityCase.edges)
            assertMatches(
                layout,
                expectedNodes: expected.nodes,
                expectedEdges: expected.edges,
                expectedWidth: expected.width,
                expectedHeight: expected.height,
                label: parityCase.name
            )
        }
    }

    // MARK: - shared assertions

    private func assertMatches(
        _ layout: DagLayout,
        expectedNodes: [ExpectedNode],
        expectedEdges: [ExpectedEdge],
        expectedWidth: Double,
        expectedHeight: Double,
        label: String
    ) {
        XCTAssertEqual(layout.width, expectedWidth, accuracy: tolerance, "\(label): width")
        XCTAssertEqual(layout.height, expectedHeight, accuracy: tolerance, "\(label): height")

        XCTAssertEqual(layout.nodes.count, expectedNodes.count, "\(label): node count")
        let laidById = Dictionary(uniqueKeysWithValues: layout.nodes.map { ($0.id, $0) })
        for expected in expectedNodes {
            guard let laid = laidById[expected.id] else {
                XCTFail("\(label): node \(expected.id) missing from Swift layout")
                continue
            }
            XCTAssertEqual(laid.x, expected.x, accuracy: tolerance, "\(label): \(expected.id).x")
            XCTAssertEqual(laid.y, expected.y, accuracy: tolerance, "\(label): \(expected.id).y")
            XCTAssertEqual(laid.w, expected.w, accuracy: tolerance, "\(label): \(expected.id).w")
            XCTAssertEqual(laid.h, expected.h, accuracy: tolerance, "\(label): \(expected.id).h")
            XCTAssertEqual(laid.layer, expected.layer, "\(label): \(expected.id).layer")
        }

        // Edges compare in order — the TS emits them deterministically and
        // the port must preserve that order too.
        XCTAssertEqual(layout.edges.count, expectedEdges.count, "\(label): edge count")
        for (laid, expected) in zip(layout.edges, expectedEdges) {
            XCTAssertEqual(laid.fromId, expected.fromId, "\(label): edge fromId")
            XCTAssertEqual(laid.toId, expected.toId, "\(label): edge toId")
            XCTAssertEqual(laid.svgPath, expected.path, "\(label): edge path string")
        }
    }
}
