import Foundation

// Codable models mirroring socrat's HTTP API. The canonical definitions are
// the zod schemas in `packages/shared/src/index.ts` — this file transcribes
// them, it does not define them. See ios/API.md for the endpoint-by-endpoint
// contract and the change rule.
//
// Rules of thumb applied throughout:
//
//  · A zod field marked `.nullable()` or `.optional()` becomes a Swift
//    Optional. Swift's synthesized Decodable treats a missing key and an
//    explicit `null` the same way for an Optional property, so one Optional
//    covers both. Everything else is always present on the wire and is
//    modeled non-optional.
//  · Keys are camelCase on both sides, so no CodingKeys anywhere except
//    where a Swift case name can't be the raw value (`in_progress` etc.,
//    handled with explicit enum raw values instead).
//  · `z.iso.datetime()` timestamps stay `String`. Node emits
//    `new Date().toISOString()` — ISO-8601 *with* fractional seconds, which
//    JSONDecoder's `.iso8601` strategy refuses to parse. They're kept raw
//    and parsed on demand via `Date(iso:)` below; nothing sorts on them
//    except lexicographically, which ISO-8601 supports natively.
//  · Everything is Hashable so SwiftUI can diff it and `ForEach(_:id:\.self)`
//    works on the id-less value types (Edge, Citation).

// MARK: - agent config

/// The four models selectable for either agent (judge or architect).
/// Raw values are the wire ids; `label` is the short name the pickers show
/// (MODEL_LABELS in apps/web/lib/models.ts).
enum AgentModel: String, Codable, CaseIterable, Hashable, Identifiable, Sendable {
    case sonnet = "claude-sonnet-5"
    case fable = "claude-fable-5"
    case opus = "claude-opus-4-8"
    case haiku = "claude-haiku-4-5"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .sonnet: return "sonnet"
        case .fable: return "fable"
        case .opus: return "opus"
        case .haiku: return "haiku"
        }
    }

    /// NO_EFFORT_MODELS: haiku rejects `output_config.effort`. The server
    /// normalizes effort to null for these rather than 400ing, but the
    /// pickers should disable the control instead of sending a doomed value.
    var acceptsEffort: Bool { self != .haiku }
}

enum Effort: String, Codable, CaseIterable, Hashable, Identifiable, Sendable {
    case low, medium, high, max

    var id: String { rawValue }
    var label: String { rawValue }
}

/// Per-node judge override. `effort` is null for models that don't accept it.
struct JudgeConfig: Codable, Hashable, Sendable {
    var model: AgentModel
    var effort: Effort?

    /// DEFAULT_JUDGE_CONFIG — what a node with `judgeConfig == nil` runs.
    static let `default` = JudgeConfig(model: .sonnet, effort: .high)

    // The zod schema is `.nullable()`, NOT `.optional()` — the effort key
    // must be present even when nil. Synthesized Encodable would omit it
    // (encodeIfPresent), 400ing every effort-less (haiku) config.
    private enum CodingKeys: String, CodingKey { case model, effort }
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(model, forKey: .model)
        try container.encode(effort, forKey: .effort)
    }
}

/// Course-wide architect override (generation, retries, decompositions).
struct ArchitectConfig: Codable, Hashable, Sendable {
    var model: AgentModel
    var effort: Effort?

    /// DEFAULT_ARCHITECT_CONFIG — what a course with `architectConfig == nil`
    /// runs.
    static let `default` = ArchitectConfig(model: .fable, effort: .max)

    // Same explicit-null requirement as JudgeConfig.
    private enum CodingKeys: String, CodingKey { case model, effort }
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(model, forKey: .model)
        try container.encode(effort, forKey: .effort)
    }
}

// MARK: - usage & cost

struct Usage: Codable, Hashable, Sendable {
    let inputTokens: Int
    let outputTokens: Int
    let cacheCreationInputTokens: Int
    let cacheReadInputTokens: Int
    let costUsd: Double
}

/// Per-node cost: judge = chat-turn spend (all branches); architect =
/// decomposition jobs targeting this node.
struct NodeCost: Codable, Hashable, Sendable {
    let judgeUsd: Double
    let architectUsd: Double

    var totalUsd: Double { judgeUsd + architectUsd }
}

struct CourseCostBreakdown: Codable, Hashable, Sendable {
    /// Initial architect generation, incl. retries.
    let generationUsd: Double
    /// All decompose_node architect jobs.
    let decompositionUsd: Double
    /// All judge chat-turn spend.
    let judgeUsd: Double
    let totalUsd: Double
    /// Keyed by node id; nodes with no spend may be absent.
    let perNode: [String: NodeCost]
}

/// formatUsd (apps/web/lib/api.ts) — always two decimals, always prefixed.
func formatUsd(_ n: Double) -> String {
    String(format: "$%.2f", n)
}

/// formatBytes (apps/web/lib/api.ts) — reference-item sizes.
func formatBytes(_ n: Int) -> String {
    if n < 1024 { return "\(n) B" }
    if n < 1024 * 1024 { return "\(Int((Double(n) / 1024).rounded())) KB" }
    return String(format: "%.1f MB", Double(n) / (1024 * 1024))
}

/// shortModel — the pickers' short name for an arbitrary wire model string
/// (ChatTurn.model is a plain string, not the enum: the server records
/// whatever produced the turn, which may outlive this build's enum).
func shortModel(_ model: String?) -> String {
    guard let model, !model.isEmpty else { return "" }
    return AgentModel(rawValue: model)?.label ?? model
}

// MARK: - course graph

enum DiagramKind: String, Codable, Hashable, Sendable {
    case problem, solution
}

struct Diagram: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let kind: DiagramKind
    /// Inline SVG markup, rendered by DiagramView.
    let svg: String
    let caption: String?
    /// The Architect's render brief (absent on Judge/legacy diagrams). Kept
    /// for debugging and future re-renders.
    let brief: String?
}

enum NodeKind: String, Codable, CaseIterable, Hashable, Sendable {
    case concept, consolidation
}

/// `.unknown` absorbs any status a newer server adds: this client polls the
/// course graph continuously, and a single unfamiliar string would otherwise
/// fail every CourseDetail/NodeDetail decode and brick the screen.
enum NodeStatus: String, Codable, CaseIterable, Hashable, Sendable {
    case unvisited
    case inProgress = "in_progress"
    case solved
    case revealed
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = NodeStatus(rawValue: raw) ?? .unknown
    }

    /// isTerminal — the node is done, one way or the other.
    var isTerminal: Bool { self == .solved || self == .revealed }
}

/// Tracks the climb-back-up lifecycle of a node that was decomposed.
/// nil = never decomposed; `.pending` = prerequisite subgraph inserted,
/// waiting for all inserted prerequisites to reach a terminal state;
/// `.reposed` = the system re-pose turn has been appended (exactly once).
enum DecompositionState: String, Codable, Hashable, Sendable {
    case pending, reposed
}

/// Prerequisite edge: derive `fromId` before `toId`.
struct Edge: Codable, Hashable, Identifiable, Sendable {
    let fromId: String
    let toId: String

    /// Synthesized for ForEach — edges have no server-side id, and the pair
    /// is unique within a course.
    var id: String { "\(fromId)->\(toId)" }
}

/// `.unknown` absorbs any status a newer server adds: an unfamiliar string
/// would otherwise fail the whole course-list decode on every poll and leave
/// the client with no way back.
enum CourseStatus: String, Codable, CaseIterable, Hashable, Sendable {
    case generating, ready, rejected, failed, cancelled
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = CourseStatus(rawValue: raw) ?? .unknown
    }

    /// Retry only applies to these three (POST .../retry 409s otherwise);
    /// a status this build doesn't understand is never offered a retry.
    var isRetryable: Bool { self == .failed || self == .rejected || self == .cancelled }
}

enum ReferenceType: String, Codable, Hashable, Sendable {
    case pdf, text, image, url
}

struct ReferenceItem: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let type: ReferenceType
    /// Original filename, or the URL itself for type `.url`.
    let name: String
    let bytes: Int?
    /// Filename under the course's reference/ dir; nil for URLs.
    let storedAs: String?
}

/// Soft cap on total reference payload — a bypassable client-side warning,
/// not a server limit.
let referenceSoftCapBytes = 20 * 1024 * 1024

struct Course: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let topic: String
    let status: CourseStatus
    let rejectionReason: String?
    /// nil = ArchitectConfig.default.
    let architectConfig: ArchitectConfig?
    /// Architect-written overview, set on finalize.
    let overview: String?
    let edges: [Edge]
    let reference: [ReferenceItem]
    let createdAt: String
    let updatedAt: String
}

/// Public (client-safe) view of a node: for un-revealed concept nodes the
/// solution script and solution diagrams are stripped server-side, so the
/// client can never leak what it never receives. Consolidation nodes are
/// always fully visible.
struct PublicNode: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let kind: NodeKind
    let name: String
    /// SP-form problem statement. Empty for consolidation nodes.
    let problem: String
    /// Architect reasoning script — nil while locked.
    let solution: String?
    let status: NodeStatus
    /// Topological display order (1-based). Guidance only, never enforced.
    let recommendedOrder: Int?
    /// Per-node judge override; nil = JudgeConfig.default.
    let judgeConfig: JudgeConfig?
    /// Problem diagrams always; solution diagrams only once unlocked.
    let diagrams: [Diagram]
    /// If this node was inserted by decomposing another node, the id of that
    /// decomposed node (drives the "inserted" badge + climb-back-up trigger).
    let insertedBy: String?
    let decompositionState: DecompositionState?
    /// True when solution diagrams exist but are still locked.
    let hasLockedSolutionDiagrams: Bool
    let createdAt: String

    /// isNodeUnlocked — consolidation nodes are always open; concept nodes
    /// open once solved or revealed.
    var isUnlocked: Bool { kind == .consolidation || status.isTerminal }

    /// Convenience splits for the node view, which renders the two diagram
    /// kinds in different places.
    var problemDiagrams: [Diagram] { diagrams.filter { $0.kind == .problem } }
    var solutionDiagrams: [Diagram] { diagrams.filter { $0.kind == .solution } }
}

// MARK: - chat

/// `.unknown` absorbs any verdict a newer server adds: verdicts ride along
/// with every chat turn, so an unfamiliar string would fail the node decode
/// and hide a thread the user can still read.
enum Verdict: String, Codable, CaseIterable, Hashable, Sendable {
    case correct
    case notQuite = "not_quite"
    case decompose
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Verdict(rawValue: raw) ?? .unknown
    }

    var label: String {
        switch self {
        case .correct: return "correct"
        case .notQuite: return "not quite"
        case .decompose: return "decompose"
        case .unknown: return "unknown"
        }
    }
}

enum ChatRole: String, Codable, CaseIterable, Hashable, Sendable {
    case user, judge, system
}

struct Citation: Codable, Hashable, Sendable {
    let title: String
    let url: String
    let citedText: String?
}

struct ChatTurn: Codable, Hashable, Identifiable, Sendable {
    let id: String
    /// nil for the root turn.
    let parentId: String?
    let role: ChatRole
    /// Markdown content. For system turns: the re-posed problem etc.
    let content: String
    let verdict: Verdict?
    /// Judge-generated inline SVGs rendered with the message.
    let diagrams: [String]
    let citations: [Citation]
    let usage: Usage?
    /// Model that produced a judge turn; nil otherwise. A raw wire string —
    /// run it through `shortModel(_:)` for display.
    let model: String?
    let createdAt: String
}

/// pluto ChatTree shape: flat turns + parentId, plus the active head.
struct ChatTree: Codable, Hashable, Sendable {
    /// Course-node id this chat belongs to.
    let nodeId: String
    let turns: [ChatTurn]
    /// Head of the active path; the next message becomes its child.
    let activeId: String?

    /// activePath — root→activeId, the turns actually shown in the thread.
    /// Walks parent links up from the head and reverses, so a reverted or
    /// abandoned branch never appears.
    var activePath: [ChatTurn] {
        guard let activeId else { return [] }
        var byId: [String: ChatTurn] = [:]
        for turn in turns { byId[turn.id] = turn }
        var path: [ChatTurn] = []
        var cursor: String? = activeId
        // `seen` guards against a cycle in malformed data — without it a
        // corrupt parent link would spin forever on the main thread.
        var seen = Set<String>()
        while let id = cursor, let turn = byId[id], seen.insert(id).inserted {
            path.append(turn)
            cursor = turn.parentId
        }
        return path.reversed()
    }
}

// MARK: - jobs & activity

/// `.unknown` absorbs any job type a newer server adds: JobProgress is
/// embedded in CourseDetail, so an unfamiliar string would fail the decode
/// the run view polls for.
enum JobType: String, Codable, Hashable, Sendable {
    case generateCourse = "generate_course"
    case decomposeNode = "decompose_node"
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = JobType(rawValue: raw) ?? .unknown
    }
}

/// One line of the live Architect activity feed. An "error" kind is
/// deliberately absent server-side: run failures surface via course.failed /
/// the job record, not the transient feed.
///
/// Deviation from a straight mirror: `.unknown` absorbs any kind a newer
/// server adds. The feed is decorative, and without this a single unfamiliar
/// string would fail the whole CourseDetail decode and blank the run view.
enum ActivityKind: String, Codable, Hashable, Sendable {
    case thinking
    case webSearch = "web_search"
    case toolCall = "tool_call"
    case nodeCreated = "node_created"
    case nudge
    case diagramRendered = "diagram_rendered"
    case diagramFailed = "diagram_failed"
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ActivityKind(rawValue: raw) ?? .unknown
    }
}

struct ActivityEvent: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let kind: ActivityKind
    let label: String
    let at: String
}

/// Live view of an in-flight Architect job: the ring buffer of recent
/// activity plus the counters shown in the run view. In-memory server-side
/// only — embedded in CourseDetail while a job is running.
struct JobProgress: Codable, Hashable, Sendable {
    let jobId: String
    let type: JobType
    let courseId: String
    let nodeId: String?
    let startedAt: String
    /// Completed agent-loop iterations (API responses) so far.
    let iteration: Int
    let maxIterations: Int
    let nodesCreated: Int
    let usageSoFar: Usage
    /// Most recent activity events, oldest first (bounded server-side).
    let activity: [ActivityEvent]
}

// MARK: - API responses

struct CourseListItem: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let topic: String
    let status: CourseStatus
    let rejectionReason: String?
    let nodeCount: Int
    let solvedCount: Int
    let revealedCount: Int
    let costUsd: Double
    let createdAt: String

    /// Fraction of nodes in a terminal state, for the row's progress bar.
    /// 0 for an empty course rather than a divide-by-zero NaN.
    var progress: Double {
        guard nodeCount > 0 else { return 0 }
        return Double(solvedCount + revealedCount) / Double(nodeCount)
    }
}

struct CourseDetail: Codable, Hashable, Sendable {
    let course: Course
    let nodes: [PublicNode]
    let costUsd: Double
    let costBreakdown: CourseCostBreakdown
    /// Live snapshot of the course's running Architect job; nil when no job
    /// is running (a queued job has no progress yet).
    let activeJob: JobProgress?
}

struct NodeDetail: Codable, Hashable, Sendable {
    let node: PublicNode
    let chat: ChatTree
    /// Whether a decompose job for this node is queued/running.
    let decompositionPending: Bool
    let cost: NodeCost
}

/// Response to POST .../messages — the committed turns + updated node.
struct JudgeTurnResponse: Codable, Hashable, Sendable {
    let turns: [ChatTurn]
    let node: PublicNode
    let activeId: String
}

/// 202 payload of POST /api/courses, and of retry/cancel; also the body of
/// the DELETE response.
struct CreateCourseResponse: Codable, Hashable, Sendable {
    let courseId: String
}

/// 202 payload of POST .../nodes/:nodeId/decompose.
struct JobIdResponse: Codable, Hashable, Sendable {
    let jobId: String
}

// MARK: - timestamps

extension Date {
    /// Parses one of the API's `z.iso.datetime()` strings. Node emits
    /// fractional seconds (`...T12:34:56.789Z`), which the plain
    /// `.withInternetDateTime` option set rejects, so both formatters are
    /// tried. Returns nil rather than trapping on anything unexpected —
    /// timestamps are display-only here.
    init?(iso: String) {
        if let d = ISO8601Parsing.fractional.date(from: iso) {
            self = d
        } else if let d = ISO8601Parsing.plain.date(from: iso) {
            self = d
        } else {
            return nil
        }
    }
}

private enum ISO8601Parsing {
    // ISO8601DateFormatter is documented thread-safe once configured; these
    // are configured exactly once here and never mutated.
    nonisolated(unsafe) static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    nonisolated(unsafe) static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
}
