import type {
  ActivityKind,
  ChatTurn,
  Citation,
  JudgeConfig,
  Usage,
  Verdict,
} from "@socrat/shared";

/**
 * Contracts between the agent implementations (agents/*.ts) and the API/job
 * layer (routes, jobs.ts). The API layer owns ALL state mutation for judge
 * turns (committing turns/verdicts/status atomically); the Architect mutates
 * the store directly through its tool handlers (create_node/add_edge/...),
 * reporting progress via the callback.
 */

// ---------------------------------------------------------------------------
// Architect
// ---------------------------------------------------------------------------

/**
 * Callbacks and cancellation the job runner hands to an Architect run.
 * `activity`/`usage` feed the live progress tracker (must never throw back
 * into the agent); aborting `signal` ends the run with outcome "cancelled".
 */
export interface ArchitectRunHooks {
  activity: (kind: ActivityKind, label: string) => void;
  usage: (usageSoFar: Usage, iteration: number) => void;
  signal: AbortSignal;
}

export type GenerateCourseResult =
  | { outcome: "finalized"; overview: string; usage: Usage }
  | { outcome: "rejected"; reason: string; usage: Usage }
  | { outcome: "cancelled"; usage: Usage }
  | { outcome: "error"; error: string; usage: Usage };

/**
 * Run the Architect over a course in status "generating": feasibility gate,
 * then full DAG generation via store-writing tools, ending in exactly one
 * consolidation node + finalize_course. Does NOT set course status — the
 * job runner does that from the returned outcome. Must call
 * recomputeRecommendedOrder before returning "finalized".
 */
export type GenerateCourseFn = (
  courseId: string,
  hooks: ArchitectRunHooks,
) => Promise<GenerateCourseResult>;

export type DecomposeNodeResult =
  | { outcome: "done"; insertedNodeIds: string[]; usage: Usage }
  | { outcome: "cancelled"; usage: Usage }
  | { outcome: "error"; error: string; usage: Usage };

/**
 * Run the Architect to insert a prerequisite subgraph for `nodeId`:
 * new nodes created with insertedBy=nodeId and edges INTO nodeId (plus
 * internal edges among the inserted nodes). Sets nothing on the decomposed
 * node itself — the job runner marks decompositionState. Must call
 * recomputeRecommendedOrder before returning "done".
 */
export type DecomposeNodeFn = (
  courseId: string,
  nodeId: string,
  decompositionReason: string,
  hooks: ArchitectRunHooks,
) => Promise<DecomposeNodeResult>;

// ---------------------------------------------------------------------------
// Judge
// ---------------------------------------------------------------------------

export interface JudgeTurnInput {
  courseId: string;
  nodeId: string;
  /** The user's new message (already validated non-empty). */
  userContent: string;
  /**
   * The active chat path root-first, NOT including the new user message.
   * System turns (posed problem, re-posed problem) are included.
   */
  history: ChatTurn[];
  judgeConfig: JudgeConfig;
  /**
   * Optional live-streaming hook: called with incremental fragments of the
   * judge's user-facing message text as the model generates it (extracted
   * from the verdict tool's streamed input). Concatenating every fragment
   * yields a prefix of (and finally, approximately, the full) message.
   * Fragments are best-effort display hints — the committed message is the
   * one on JudgeTurnOutput. Never throws back into the agent.
   */
  onDelta?: (text: string) => void;
}

export interface JudgeTurnOutput {
  verdict: Verdict;
  /** The judge's user-facing message (markdown). */
  message: string;
  /** Inline SVG strings to render with the message. May be empty. */
  diagrams: string[];
  citations: Citation[];
  /** Only set when verdict === "decompose". */
  decompositionReason: string | null;
  usage: Usage;
  /** Model id that produced the turn. */
  model: string;
}

/**
 * One SP turn. Pure with respect to application state: reads the node's
 * hidden solution script and course summaries from the store, calls the
 * model, and returns the result — the caller commits everything.
 */
export type RunJudgeTurnFn = (input: JudgeTurnInput) => Promise<JudgeTurnOutput>;

// ---------------------------------------------------------------------------
// Summarizer
// ---------------------------------------------------------------------------

/**
 * Summarize a terminal node (concept, user's derivation path or skip, key
 * insight, tangent one-liners) and persist via writeSummary. Fire-and-forget
 * from the caller's perspective; must never throw (log and swallow).
 */
export type SummarizeNodeFn = (
  courseId: string,
  nodeId: string,
) => Promise<void>;
