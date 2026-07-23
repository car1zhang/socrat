import CoreGraphics
import Foundation

// MARK: - layered DAG layout (Swift port of apps/web/lib/dagLayout.ts)
//
// Layered DAG layout, flowing top → down: layer = longest path from the
// roots (roots in the top row, the consolidation finale at the bottom);
// within-layer (horizontal) order is settled with a few barycenter-of-
// parents passes to cheaply reduce crossings.
//
// This is a faithful port of the web implementation, not a reinterpretation:
// same constants, same algorithm, same output geometry, so a parity test can
// diff this against JSON emitted by layoutDag() in TypeScript.
//
// Numeric fidelity notes (the places a naive port would drift):
//
//  1. Everything is `Double`. A JS `number` IS an IEEE-754 binary64, and the
//     only operations here are +, -, *, / and comparisons — so with the same
//     operand order the results are bit-identical. Do NOT introduce `CGFloat`
//     arithmetic (identical on 64-bit, but it invites a Float somewhere) and
//     do NOT reassociate the sums: `rowWidth` accumulates left to right and
//     the barycenter sum reduces in parent order, exactly like the TS.
//  2. `Array.prototype.sort` is stable per spec (ES2019+); Swift's `sort` is
//     NOT. Both ordering passes (recommendedOrder, then barycenter) rely on
//     ties keeping their previous order, so they go through `stableSorted`
//     below. Using Swift's `sorted` directly is the single most likely way
//     to make this port silently disagree with the web layout.
//  3. `recommendedOrder ?? Number.MAX_SAFE_INTEGER` is reproduced with the
//     literal 9007199254740991 rather than `Int.max`, and the comparator
//     compares (`<`) instead of subtracting, so an unordered node can't
//     overflow the way the JS subtraction can't.
//
// This file is intentionally UI-free — no SwiftUI import. The view layer
// maps `LaidNode.id` back to its model object and draws the curve from the
// four control points.

// MARK: - metrics

/// Layout constants, 1:1 with the exported/private constants at the top of
/// dagLayout.ts. `nodeW`/`nodeH`/`capsuleW`/`capsuleH` are exported there
/// because the renderer needs them too.
enum DagMetrics {
    static let nodeW: Double = 168
    static let nodeH: Double = 56
    static let capsuleW: Double = 118
    static let capsuleH: Double = 62
    /// Between siblings in a row.
    static let gapX: Double = 44
    /// Between layers.
    static let gapY: Double = 88
    static let pad: Double = 40
}

// MARK: - input

/// The projection of a `PublicNode` the layout consumes — id, the
/// concept/consolidation discriminator (consolidation nodes lay out as the
/// narrower/taller "capsule"), and the recommended order used as the initial
/// within-layer sort key. Decoupling the layout from the full model keeps it
/// trivially constructible from a JSON fixture in the parity test.
struct DagNodeInput: Equatable, Codable {
    let id: String
    let kind: NodeKind
    /// Topological display order (1-based), nil when the server left it null.
    let recommendedOrder: Int?

    init(id: String, kind: NodeKind, recommendedOrder: Int?) {
        self.id = id
        self.kind = kind
        self.recommendedOrder = recommendedOrder
    }

    init(_ node: PublicNode) {
        self.init(id: node.id, kind: node.kind, recommendedOrder: node.recommendedOrder)
    }
}

// MARK: - output

struct LaidNode: Equatable, Codable {
    /// The input node's id — the caller looks the model object back up by it.
    let id: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let layer: Int
}

/// A prerequisite edge routed as a vertical cubic Bézier: bottom center of
/// the prerequisite → top center of the dependent, with both control points
/// on the vertical midline between them.
struct LaidEdge: Equatable, Codable {
    let fromId: String
    let toId: String
    let start: CGPoint
    let control1: CGPoint
    let control2: CGPoint
    let end: CGPoint

    /// The same curve as the SVG `d` attribute the web renderer emits.
    /// Exists for parity testing (and for anything that wants to hand the
    /// path to a web view); the drawing code should use the points.
    var svgPath: String {
        "M \(dagNumber(start.x)) \(dagNumber(start.y))"
            + " C \(dagNumber(control1.x)) \(dagNumber(control1.y)),"
            + " \(dagNumber(control2.x)) \(dagNumber(control2.y)),"
            + " \(dagNumber(end.x)) \(dagNumber(end.y))"
    }
}

struct DagLayout: Equatable, Codable {
    let nodes: [LaidNode]
    let edges: [LaidEdge]
    let width: Double
    let height: Double

    static let empty = DagLayout(nodes: [], edges: [], width: 0, height: 0)
}

/// Formats a coordinate the way JS template interpolation of a `number`
/// does: integral values without a fractional part ("40", not "40.0"),
/// everything else via the shortest round-trip representation. All
/// coordinates this layout produces are multiples of 0.5, so the two agree.
private func dagNumber(_ v: Double) -> String {
    guard v.isFinite else { return "\(v)" }
    if v == v.rounded(), abs(v) < 1e15 { return String(Int(v)) }
    return String(v)
}

// MARK: - stable sort

/// Order-preserving sort for ties, matching `Array.prototype.sort`'s
/// spec-guaranteed stability (Swift's `sorted` gives no such guarantee).
private func stableSorted<T>(_ items: [T], by less: (T, T) -> Bool) -> [T] {
    items.enumerated()
        .sorted { a, b in
            if less(a.element, b.element) { return true }
            if less(b.element, a.element) { return false }
            return a.offset < b.offset
        }
        .map(\.element)
}

// MARK: - layout

/// Convenience overload for the view layer, which holds `PublicNode`s.
func layoutDag(nodes: [PublicNode], edges: [Edge]) -> DagLayout {
    layoutDag(nodes: nodes.map { DagNodeInput($0) }, edges: edges)
}

func layoutDag(nodes: [DagNodeInput], edges: [Edge]) -> DagLayout {
    if nodes.isEmpty { return .empty }

    let ids = Set(nodes.map(\.id))
    let validEdges = edges.filter { ids.contains($0.fromId) && ids.contains($0.toId) }

    // Parent/child adjacency keeps duplicate edges as duplicates, exactly
    // like the TS: they inflate indegree AND weight the barycenter average,
    // and "dedupe them here" would be a behavior change, not a cleanup.
    var parents: [String: [String]] = [:]
    var children: [String: [String]] = [:]
    for n in nodes {
        parents[n.id] = []
        children[n.id] = []
    }
    for e in validEdges {
        parents[e.toId]?.append(e.fromId)
        children[e.fromId]?.append(e.toId)
    }

    // longest path from roots via Kahn's algorithm
    var layer: [String: Int] = [:]
    var indegree: [String: Int] = [:]
    var queue: [String] = []
    for n in nodes {
        let d = parents[n.id]?.count ?? 0
        indegree[n.id] = d
        layer[n.id] = 0
        if d == 0 { queue.append(n.id) }
    }
    var head = 0
    while head < queue.count {
        let id = queue[head]
        head += 1
        let l = layer[id] ?? 0
        for c in children[id] ?? [] {
            layer[c] = max(layer[c] ?? 0, l + 1)
            let d = (indegree[c] ?? 1) - 1
            indegree[c] = d
            if d == 0 { queue.append(c) }
        }
    }
    // any nodes not reached (shouldn't happen in a valid DAG) stay at layer 0

    // group by layer, initial order by recommendedOrder
    var byLayer: [Int: [DagNodeInput]] = [:]
    for n in nodes {
        let l = layer[n.id] ?? 0
        byLayer[l, default: []].append(n)
    }
    let maxLayer = byLayer.keys.max() ?? 0
    // MAX_SAFE_INTEGER, the TS sentinel for "no recommendedOrder".
    let orderSentinel = 9_007_199_254_740_991
    var layers: [[DagNodeInput]] = []
    for l in 0...maxLayer {
        let arr = byLayer[l] ?? []
        layers.append(stableSorted(arr) { a, b in
            (a.recommendedOrder ?? orderSentinel) < (b.recommendedOrder ?? orderSentinel)
        })
    }

    // barycenter-of-parents ordering passes, left to right
    var orderIndex: [String: Int] = [:]
    func reindex(_ arr: [DagNodeInput]) {
        for (i, n) in arr.enumerated() { orderIndex[n.id] = i }
    }
    for arr in layers { reindex(arr) }
    for _ in 0..<2 {
        // `1..<(maxLayer + 1)` rather than `1...maxLayer`: a single-layer
        // graph (maxLayer == 0) makes the closed range invalid, while the
        // half-open one is simply empty — same as the TS loop not running.
        for l in 1..<(maxLayer + 1) {
            let arr = layers[l]
            var bary: [String: Double] = [:]
            for n in arr {
                let ps = parents[n.id] ?? []
                let scores = ps.compactMap { orderIndex[$0] }
                if scores.isEmpty {
                    bary[n.id] = Double(orderIndex[n.id] ?? 0)
                } else {
                    // Same left-to-right accumulation order as the TS reduce.
                    var sum = 0.0
                    for s in scores { sum += Double(s) }
                    bary[n.id] = sum / Double(scores.count)
                }
            }
            let sorted = stableSorted(arr) { a, b in
                (bary[a.id] ?? 0) < (bary[b.id] ?? 0)
            }
            layers[l] = sorted
            reindex(sorted)
        }
    }

    // positions: rows top → down, each row horizontally centered
    func dims(_ n: DagNodeInput) -> (w: Double, h: Double) {
        n.kind == .consolidation
            ? (DagMetrics.capsuleW, DagMetrics.capsuleH)
            : (DagMetrics.nodeW, DagMetrics.nodeH)
    }
    func rowWidth(_ arr: [DagNodeInput]) -> Double {
        var sum = 0.0
        for n in arr { sum += dims(n).w }
        return sum + DagMetrics.gapX * Double(max(0, arr.count - 1))
    }
    // layers is never empty here (nodes is non-empty, so maxLayer >= 0).
    let widest = layers.map(rowWidth).max() ?? 0

    var laid: [String: LaidNode] = [:]
    var out: [LaidNode] = []
    var y = DagMetrics.pad
    for (l, arr) in layers.enumerated() {
        // An empty layer can't occur with longest-path layering, but the TS
        // handles it (Math.max(NODE_H, ...[]) === NODE_H) and so does this.
        let rowH = max(DagMetrics.nodeH, arr.map { dims($0).h }.max() ?? DagMetrics.nodeH)
        var x = DagMetrics.pad + (widest - rowWidth(arr)) / 2
        for n in arr {
            let (w, h) = dims(n)
            let ln = LaidNode(id: n.id, x: x, y: y + (rowH - h) / 2, w: w, h: h, layer: l)
            laid[n.id] = ln
            out.append(ln)
            x += w + DagMetrics.gapX
        }
        y += rowH + DagMetrics.gapY
    }
    let height = y - DagMetrics.gapY + DagMetrics.pad

    let laidEdges: [LaidEdge] = validEdges.compactMap { e in
        guard let from = laid[e.fromId], let to = laid[e.toId] else { return nil }
        // bottom center of the prerequisite → top center of the dependent
        let x1 = from.x + from.w / 2
        let y1 = from.y + from.h
        let x2 = to.x + to.w / 2
        let y2 = to.y
        let mid = y1 + (y2 - y1) / 2
        return LaidEdge(
            fromId: e.fromId,
            toId: e.toId,
            start: CGPoint(x: x1, y: y1),
            control1: CGPoint(x: x1, y: mid),
            control2: CGPoint(x: x2, y: mid),
            end: CGPoint(x: x2, y: y2)
        )
    }

    return DagLayout(
        nodes: out,
        edges: laidEdges,
        width: DagMetrics.pad * 2 + widest,
        height: height
    )
}
