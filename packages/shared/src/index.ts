import { z } from "zod";

// ---------------------------------------------------------------------------
// Models & config
// ---------------------------------------------------------------------------

/** Models selectable for either agent (judge or architect). */
export const AgentModelSchema = z.enum([
  "claude-sonnet-5",
  "claude-fable-5",
  "claude-opus-4-8",
  "claude-haiku-4-5",
]);
export type AgentModel = z.infer<typeof AgentModelSchema>;

export const EffortSchema = z.enum(["low", "medium", "high", "max"]);
export type Effort = z.infer<typeof EffortSchema>;

// effort is null for models that don't accept it (haiku)
export const JudgeConfigSchema = z.object({
  model: AgentModelSchema,
  effort: EffortSchema.nullable(),
});
export type JudgeConfig = z.infer<typeof JudgeConfigSchema>;

export const DEFAULT_JUDGE_CONFIG: JudgeConfig = {
  model: "claude-sonnet-5",
  effort: "high",
};

export const ArchitectConfigSchema = z.object({
  model: AgentModelSchema,
  effort: EffortSchema.nullable(),
});
export type ArchitectConfig = z.infer<typeof ArchitectConfigSchema>;

export const DEFAULT_ARCHITECT_CONFIG: ArchitectConfig = {
  model: "claude-fable-5",
  effort: "max",
};

/** Models that reject the output_config.effort parameter. */
export const NO_EFFORT_MODELS: AgentModel[] = ["claude-haiku-4-5"];

/** USD per million tokens: [input, output, cacheRead, cacheWrite]. */
export const MODEL_PRICING: Record<string, [number, number, number, number]> = {
  "claude-fable-5": [10, 50, 1, 12.5],
  "claude-opus-4-8": [5, 25, 0.5, 6.25],
  "claude-sonnet-5": [3, 15, 0.3, 3.75],
  "claude-haiku-4-5": [1, 5, 0.1, 1.25],
};

export const UsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheCreationInputTokens: z.number(),
  cacheReadInputTokens: z.number(),
  costUsd: z.number(),
});
export type Usage = z.infer<typeof UsageSchema>;

export const EMPTY_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  costUsd: 0,
};

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheCreationInputTokens:
      a.cacheCreationInputTokens + b.cacheCreationInputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    costUsd: a.costUsd + b.costUsd,
  };
}

const FALLBACK_PRICING: [number, number, number, number] = [10, 50, 1, 12.5];

export function computeCostUsd(
  model: string,
  u: Omit<Usage, "costUsd">,
): number {
  const p = MODEL_PRICING[model] ?? FALLBACK_PRICING;
  return (
    (u.inputTokens * p[0] +
      u.outputTokens * p[1] +
      u.cacheReadInputTokens * p[2] +
      u.cacheCreationInputTokens * p[3]) /
    1e6
  );
}

export const CitationSchema = z.object({
  title: z.string(),
  url: z.string(),
  citedText: z.string().optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

// ---------------------------------------------------------------------------
// Course graph
// ---------------------------------------------------------------------------

export const DiagramSchema = z.object({
  id: z.string(),
  kind: z.enum(["problem", "solution"]),
  svg: z.string(),
  caption: z.string().nullable(),
  /** The Architect's render brief (absent on Judge/legacy diagrams). Kept for
   * debugging and future re-renders. */
  brief: z.string().nullable().optional(),
});
export type Diagram = z.infer<typeof DiagramSchema>;

export const NodeKindSchema = z.enum(["concept", "consolidation"]);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const NodeStatusSchema = z.enum([
  "unvisited",
  "in_progress",
  "solved",
  "revealed",
]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export function isTerminal(status: NodeStatus): boolean {
  return status === "solved" || status === "revealed";
}

/**
 * Tracks the climb-back-up lifecycle of a node that was decomposed.
 * null = never decomposed; "pending" = prerequisite subgraph inserted,
 * waiting for all inserted prerequisites to reach a terminal state;
 * "reposed" = the system re-pose turn has been appended (exactly once).
 */
export const DecompositionStateSchema = z
  .enum(["pending", "reposed"])
  .nullable();

export const CourseNodeSchema = z.object({
  id: z.string(),
  kind: NodeKindSchema,
  name: z.string(),
  /** SP-form problem statement. Empty for consolidation nodes. */
  problem: z.string(),
  /** Architect reasoning script — hidden until solved/revealed for concept
   * nodes; the synthesis/extensions/further-reading content for consolidation
   * nodes (always visible). */
  solution: z.string(),
  status: NodeStatusSchema,
  /** Topological display order (1-based). Guidance only, never enforced. */
  recommendedOrder: z.number().int().nullable(),
  /** Per-node judge override; null = DEFAULT_JUDGE_CONFIG. */
  judgeConfig: JudgeConfigSchema.nullable(),
  diagrams: z.array(DiagramSchema),
  /** If this node was inserted by decomposing another node, the id of that
   * decomposed node (drives the "inserted" badge + climb-back-up trigger). */
  insertedBy: z.string().nullable(),
  decompositionState: DecompositionStateSchema,
  createdAt: z.iso.datetime(),
});
export type CourseNode = z.infer<typeof CourseNodeSchema>;

/** Prerequisite edge: derive `fromId` before `toId`. */
export const EdgeSchema = z.object({
  fromId: z.string(),
  toId: z.string(),
});
export type Edge = z.infer<typeof EdgeSchema>;

export const CourseStatusSchema = z.enum([
  "generating",
  "ready",
  "rejected",
  "failed",
  "cancelled",
]);
export type CourseStatus = z.infer<typeof CourseStatusSchema>;

export const ReferenceItemSchema = z.object({
  id: z.string(),
  type: z.enum(["pdf", "text", "image", "url"]),
  /** Original filename, or the URL itself for type "url". */
  name: z.string(),
  bytes: z.number().nullable(),
  /** Filename under the course's reference/ dir; null for URLs. */
  storedAs: z.string().nullable(),
});
export type ReferenceItem = z.infer<typeof ReferenceItemSchema>;

/** Soft cap on total reference payload — warning only, bypassable. */
export const REFERENCE_SOFT_CAP_BYTES = 20 * 1024 * 1024;

export const CourseSchema = z.object({
  id: z.string(),
  topic: z.string(),
  status: CourseStatusSchema,
  rejectionReason: z.string().nullable(),
  /** Course-wide architect override (generation, retries, decompositions);
   * null = DEFAULT_ARCHITECT_CONFIG. */
  architectConfig: ArchitectConfigSchema.nullable(),
  /** Architect-written overview, set on finalize. */
  overview: z.string().nullable(),
  edges: z.array(EdgeSchema),
  reference: z.array(ReferenceItemSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Course = z.infer<typeof CourseSchema>;

// ---------------------------------------------------------------------------
// Chat (pluto ChatTree shape: flat turns + parentId, active head)
// ---------------------------------------------------------------------------

export const VerdictSchema = z.enum(["correct", "not_quite", "decompose"]);
export type Verdict = z.infer<typeof VerdictSchema>;

export const ChatRoleSchema = z.enum(["user", "judge", "system"]);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const ChatTurnSchema = z.object({
  id: z.string(),
  /** null for the root turn. */
  parentId: z.string().nullable(),
  role: ChatRoleSchema,
  /** Markdown content. For system turns: the re-posed problem etc. */
  content: z.string(),
  verdict: VerdictSchema.nullable(),
  /** Judge-generated inline SVGs rendered with the message. */
  diagrams: z.array(z.string()),
  citations: z.array(CitationSchema),
  usage: UsageSchema.nullable(),
  /** Model that produced a judge turn; null otherwise. */
  model: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type ChatTurn = z.infer<typeof ChatTurnSchema>;

export const ChatTreeSchema = z.object({
  /** Course-node id this chat belongs to. */
  nodeId: z.string(),
  turns: z.array(ChatTurnSchema),
  /** Head of the active path; next message becomes its child. */
  activeId: z.string().nullable(),
});
export type ChatTree = z.infer<typeof ChatTreeSchema>;

export const SummarySchema = z.object({
  nodeId: z.string(),
  text: z.string(),
  createdAt: z.iso.datetime(),
});
export type Summary = z.infer<typeof SummarySchema>;

// ---------------------------------------------------------------------------
// Jobs & SSE
// ---------------------------------------------------------------------------

export const JobTypeSchema = z.enum(["generate_course", "decompose_node"]);
export type JobType = z.infer<typeof JobTypeSchema>;

export const JobStatusSchema = z.enum([
  "queued",
  "running",
  "done",
  "failed",
  "cancelled",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const JobSchema = z.object({
  id: z.string(),
  type: JobTypeSchema,
  status: JobStatusSchema,
  courseId: z.string(),
  /** Set for decompose_node jobs. */
  nodeId: z.string().nullable(),
  error: z.string().nullable(),
  usage: UsageSchema.nullable(),
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type Job = z.infer<typeof JobSchema>;

/** Max activity events kept in a job's ring buffer (and sent to clients).
 * Shared so the server buffer and the client feed cap stay in lockstep. */
export const MAX_ACTIVITY_EVENTS = 100;

/** One line of the live Architect activity feed. An "error" kind is
 * deliberately omitted: run failures surface via course.failed / the job
 * record, not the transient feed. */
export const ActivityKindSchema = z.enum([
  "thinking",
  "web_search",
  "tool_call",
  "node_created",
  "nudge",
  "diagram_rendered",
  "diagram_failed",
]);
export type ActivityKind = z.infer<typeof ActivityKindSchema>;

export const ActivityEventSchema = z.object({
  id: z.string(),
  kind: ActivityKindSchema,
  label: z.string(),
  at: z.iso.datetime(),
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

/**
 * Live view of an in-flight Architect job. In-memory only (a restart fails
 * all in-flight jobs anyway): the ring buffer of recent activity plus the
 * counters shown in the run view. Embedded in CourseDetail while a job is
 * running, and streamed incrementally via job.progress events.
 */
export const JobProgressSchema = z.object({
  jobId: z.string(),
  type: JobTypeSchema,
  courseId: z.string(),
  nodeId: z.string().nullable(),
  startedAt: z.iso.datetime(),
  /** Completed agent-loop iterations (API responses) so far. */
  iteration: z.number().int(),
  maxIterations: z.number().int(),
  nodesCreated: z.number().int(),
  usageSoFar: UsageSchema,
  /** Most recent activity events, oldest first (bounded server-side). */
  activity: z.array(ActivityEventSchema),
});
export type JobProgress = z.infer<typeof JobProgressSchema>;

/** JobProgress minus the feed — the cheap per-event stats payload. */
export const JobStatsSchema = JobProgressSchema.omit({ activity: true });
export type JobStats = z.infer<typeof JobStatsSchema>;

export const SseEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("course.ready"), courseId: z.string() }),
  z.object({
    type: z.literal("course.rejected"),
    courseId: z.string(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("course.failed"),
    courseId: z.string(),
    error: z.string(),
  }),
  z.object({ type: z.literal("course.cancelled"), courseId: z.string() }),
  z.object({
    type: z.literal("node.decomposed"),
    courseId: z.string(),
    nodeId: z.string(),
    insertedNodeIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal("job.progress"),
    courseId: z.string(),
    /** Human-readable fallback (kept for compatibility; mirrors event.label). */
    message: z.string(),
    /** New feed line, when this broadcast carries one. */
    event: ActivityEventSchema.optional(),
    /** Current counters; attached to every progress broadcast. */
    stats: JobStatsSchema.optional(),
  }),
]);
export type SseEvent = z.infer<typeof SseEventSchema>;

// ---------------------------------------------------------------------------
// API DTOs
// ---------------------------------------------------------------------------

/** Generic API envelope shared between server responses and client fetches. */
export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/**
 * Public (client-safe) view of a node. For un-revealed concept nodes the
 * solution script and solution diagrams are stripped server-side — the
 * client can never leak what it never receives. Consolidation nodes are
 * always fully visible.
 */
export const PublicNodeSchema = CourseNodeSchema.omit({
  solution: true,
  diagrams: true,
}).extend({
  /** null while locked. */
  solution: z.string().nullable(),
  /** Problem diagrams always; solution diagrams only once unlocked. */
  diagrams: z.array(DiagramSchema),
  /** True when solution diagrams exist but are still locked. */
  hasLockedSolutionDiagrams: z.boolean(),
});
export type PublicNode = z.infer<typeof PublicNodeSchema>;

export function isNodeUnlocked(node: {
  kind: NodeKind;
  status: NodeStatus;
}): boolean {
  return node.kind === "consolidation" || isTerminal(node.status);
}

export function toPublicNode(node: CourseNode): PublicNode {
  const unlocked = isNodeUnlocked(node);
  return {
    ...node,
    solution: unlocked ? node.solution : null,
    diagrams: unlocked
      ? node.diagrams
      : node.diagrams.filter((d) => d.kind === "problem"),
    hasLockedSolutionDiagrams:
      !unlocked && node.diagrams.some((d) => d.kind === "solution"),
  };
}

/** Per-node cost: judge = chat-turn spend (all branches); architect =
 * decomposition jobs targeting this node. */
export const NodeCostSchema = z.object({
  judgeUsd: z.number(),
  architectUsd: z.number(),
});
export type NodeCost = z.infer<typeof NodeCostSchema>;

export const CourseCostBreakdownSchema = z.object({
  /** Initial architect generation, incl. retries. */
  generationUsd: z.number(),
  /** All decompose_node architect jobs. */
  decompositionUsd: z.number(),
  /** All judge chat-turn spend. */
  judgeUsd: z.number(),
  totalUsd: z.number(),
  perNode: z.record(z.string(), NodeCostSchema),
});
export type CourseCostBreakdown = z.infer<typeof CourseCostBreakdownSchema>;

export const CourseListItemSchema = z.object({
  id: z.string(),
  topic: z.string(),
  status: CourseStatusSchema,
  rejectionReason: z.string().nullable(),
  nodeCount: z.number(),
  solvedCount: z.number(),
  revealedCount: z.number(),
  costUsd: z.number(),
  createdAt: z.iso.datetime(),
});
export type CourseListItem = z.infer<typeof CourseListItemSchema>;

export const CourseDetailSchema = z.object({
  course: CourseSchema,
  nodes: z.array(PublicNodeSchema),
  costUsd: z.number(),
  costBreakdown: CourseCostBreakdownSchema,
  /** Live snapshot of the course's running Architect job; null when no job
   * is running (a queued job has no progress yet). */
  activeJob: JobProgressSchema.nullable(),
});
export type CourseDetail = z.infer<typeof CourseDetailSchema>;

export const NodeDetailSchema = z.object({
  node: PublicNodeSchema,
  chat: ChatTreeSchema,
  /** Whether a decompose job for this node is queued/running. */
  decompositionPending: z.boolean(),
  cost: NodeCostSchema,
});
export type NodeDetail = z.infer<typeof NodeDetailSchema>;

/** Response to POST .../messages — the committed turns + updated node. */
export const JudgeTurnResponseSchema = z.object({
  turns: z.array(ChatTurnSchema),
  node: PublicNodeSchema,
  activeId: z.string(),
});
export type JudgeTurnResponse = z.infer<typeof JudgeTurnResponseSchema>;

export const CreateCourseResponseSchema = z.object({ courseId: z.string() });
export type CreateCourseResponse = z.infer<typeof CreateCourseResponseSchema>;
