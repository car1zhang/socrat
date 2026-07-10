import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaThinkingConfigParam,
  BetaTool,
  BetaToolUnion,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  DEFAULT_ARCHITECT_CONFIG,
  EMPTY_USAGE,
  NO_EFFORT_MODELS,
  NodeKindSchema,
  type ArchitectConfig,
  type Course,
  type CourseNode,
  type Edge,
  type Effort,
} from "@socrat/shared";
import {
  addEdge,
  deleteNodes,
  listNodes,
  listSummaries,
  newId,
  nowIso,
  readChat,
  readCourse,
  readNode,
  recomputeRecommendedOrder,
  referenceDir,
  updateNode,
  writeNode,
  writeTranscript,
} from "../courseStore.js";
import { activePath } from "../chatTree.js";
import type {
  DecomposeNodeFn,
  DecomposeNodeResult,
  GenerateCourseFn,
  GenerateCourseResult,
} from "./types.js";
import {
  runAgentLoop,
  transcriptSafe,
  webSearchToolFor,
  type ToolHandler,
} from "./loop.js";
import {
  combinedUsageTracker,
  createRenderPool,
  RequestDiagramArgs,
  type RenderPool,
} from "./diagramRenderer.js";
import {
  ARCHITECT_DECOMPOSE_SYSTEM,
  ARCHITECT_GENERATE_SYSTEM,
  renderSummaries,
  renderTurns,
} from "./prompts.js";

// Fable at effort max can spend >32k tokens on a single thinking stretch;
// guidance for max-effort agentic work is ≥64k (model ceiling 128k).
const ARCHITECT_MAX_TOKENS = 100000;
// haiku-4-5 caps output at 64k; the other models take the full budget.
const HAIKU_MAX_TOKENS = 64000;

interface ArchitectModelParams {
  model: ArchitectConfig["model"];
  effort: Effort | null;
  thinking: BetaThinkingConfigParam | undefined;
  maxTokens: number;
  fallbackModels: string[];
}

/** runAgentLoop params for the course's architect config (null = default). */
function architectModelParams(
  config: ArchitectConfig | null,
): ArchitectModelParams {
  const { model, effort } = config ?? DEFAULT_ARCHITECT_CONFIG;
  return {
    model,
    effort:
      effort !== null && !NO_EFFORT_MODELS.includes(model) ? effort : null,
    // Mirrors judge.ts: fable-5 (always-on) and sonnet-5 (adaptive) must not
    // receive a thinking param; haiku doesn't support one; opus-4-8 opts in.
    thinking:
      model === "claude-opus-4-8"
        ? { type: "adaptive" as const }
        : undefined,
    maxTokens:
      model === "claude-haiku-4-5" ? HAIKU_MAX_TOKENS : ARCHITECT_MAX_TOKENS,
    // Server-side fallback only for the default tier: falling back "up" from
    // a deliberately cheaper pick would silently overspend.
    fallbackModels: model === "claude-fable-5" ? ["claude-opus-4-8"] : [],
  };
}
// Exported for the job runner's progress tracker (iteration i/max display).
export const GENERATE_MAX_ITERATIONS = 120;
export const DECOMPOSE_MAX_ITERATIONS = 60;
const MAX_DECOMPOSE_NODES = 4;
const MAX_END_TURN_NUDGES = 2;

// ---------------------------------------------------------------------------
// Tool input schemas
// ---------------------------------------------------------------------------

const RejectArgs = z.object({ reason: z.string().min(1) });
const CreateNodeArgs = z.object({
  kind: NodeKindSchema,
  name: z.string().min(1),
  problem: z.string(),
  solutionScript: z.string().min(1),
});
const CreateConceptArgs = CreateNodeArgs.omit({ kind: true });
const AddEdgeArgs = z.object({ fromId: z.string(), toId: z.string() });
const UpdateNodeArgs = z.object({
  nodeId: z.string(),
  name: z.string().optional(),
  problem: z.string().optional(),
  solutionScript: z.string().optional(),
});
const FinalizeArgs = z.object({ overview: z.string().min(1) });

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const EDGE_TOOL: BetaTool = {
  name: "add_edge",
  description:
    'Add a prerequisite edge: "derive fromId before toId". Rejected (with an explanation) if either id is unknown or the edge would create a cycle.',
  input_schema: {
    type: "object",
    properties: {
      fromId: { type: "string", description: "prerequisite node id" },
      toId: { type: "string", description: "dependent node id" },
    },
    required: ["fromId", "toId"],
  },
};

const REQUEST_DIAGRAM_TOOL: BetaTool = {
  name: "request_diagram",
  description:
    "Queue a diagram brief for concurrent rendering by a dedicated renderer agent; returns \"queued\" immediately so you can keep building. kind 'problem' diagrams are always visible (the brief must never depict or leak the solution); kind 'solution' diagrams are hidden until the node is derived or skipped. Render failures are reported when you call your terminal tool.",
  input_schema: {
    type: "object",
    properties: {
      nodeId: { type: "string" },
      kind: { type: "string", enum: ["problem", "solution"] },
      title: {
        type: "string",
        description: "Short diagram name (shown in the progress feed).",
      },
      brief: {
        type: "string",
        description:
          "Precise design (markdown): entities/boxes, flows/arrows with labels, ordering/timing, the concrete values to show, and what must NOT appear.",
      },
      animation: {
        type: "string",
        description:
          "What moves and what one loop cycle shows. Omit for a static diagram.",
      },
      caption: {
        type: "string",
        description: "Optional figure caption shown to the learner.",
      },
    },
    required: ["nodeId", "kind", "title", "brief"],
  },
};

const UPDATE_NODE_TOOL: BetaTool = {
  name: "update_node",
  description: "Partially update a node's name, problem, or solutionScript.",
  input_schema: {
    type: "object",
    properties: {
      nodeId: { type: "string" },
      name: { type: "string" },
      problem: { type: "string" },
      solutionScript: { type: "string" },
    },
    required: ["nodeId"],
  },
};

// ---------------------------------------------------------------------------
// Shared handlers
// ---------------------------------------------------------------------------

function makeNode(
  args: z.infer<typeof CreateNodeArgs>,
  insertedBy: string | null,
): CourseNode {
  return {
    id: newId(),
    kind: args.kind,
    name: args.name,
    problem: args.problem,
    solution: args.solutionScript,
    status: "unvisited",
    recommendedOrder: null,
    judgeConfig: null,
    diagrams: [],
    insertedBy,
    decompositionState: null,
    createdAt: nowIso(),
  };
}

/**
 * With `restrict` set (decomposition runs), only edges within the inserted
 * subgraph or into the decomposed node are allowed — the Architect must not
 * rewire the rest of the live course.
 */
function addEdgeHandler(
  courseId: string,
  restrict: { createdIds: Set<string>; targetId: string } | null,
): ToolHandler {
  return async (raw) => {
    const args = AddEdgeArgs.parse(raw);
    if (restrict) {
      const { createdIds, targetId } = restrict;
      if (
        !createdIds.has(args.fromId) ||
        (!createdIds.has(args.toId) && args.toId !== targetId)
      ) {
        return {
          content: `edges are limited to: from a node you created, to another node you created or to the decomposed node ${targetId}`,
          isError: true,
        };
      }
    }
    await addEdge(courseId, args); // throws with a model-fixable message
    return { content: "ok" };
  };
}

function requestDiagramHandler(
  courseId: string,
  pool: RenderPool,
  allowedIds: Set<string> | null,
): ToolHandler {
  return async (raw) => {
    const args = RequestDiagramArgs.parse(raw);
    if (allowedIds && !allowedIds.has(args.nodeId)) {
      return {
        content: `request_diagram is limited to nodes created in this run; ${args.nodeId} is not one of them`,
        isError: true,
      };
    }
    // Unknown ids fail here (model-fixable) instead of asynchronously at drain.
    if ((await readNode(courseId, args.nodeId)) === null) {
      return { content: `unknown nodeId: ${args.nodeId}`, isError: true };
    }
    pool.enqueue(args);
    return { content: "queued" };
  };
}

/** Drain the pool and format the once-only failure report. Returns null when
 * the caller may proceed (no unreported failures). */
async function drainForTerminal(
  pool: RenderPool,
  terminalName: string,
  alreadyReported: { value: boolean },
): Promise<string | null> {
  const report = await pool.drain();
  if (report.failures.length === 0 || alreadyReported.value) return null;
  alreadyReported.value = true;
  const lines = report.failures
    .map((f) => `- [node ${f.nodeId}] ${f.title}: ${f.reason}`)
    .join("\n");
  return `these diagram briefs failed to render:\n${lines}\nRe-request them with request_diagram, or call ${terminalName} again to accept the gaps.`;
}

function updateNodeHandler(
  courseId: string,
  allowedIds: Set<string> | null,
): ToolHandler {
  return async (raw) => {
    const args = UpdateNodeArgs.parse(raw);
    if (allowedIds && !allowedIds.has(args.nodeId)) {
      return {
        content: `update_node is limited to nodes created in this run; ${args.nodeId} is not one of them`,
        isError: true,
      };
    }
    await updateNode(courseId, args.nodeId, (n) => ({
      ...n,
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.problem !== undefined ? { problem: args.problem } : {}),
      ...(args.solutionScript !== undefined
        ? { solution: args.solutionScript }
        : {}),
    }));
    return { content: "ok" };
  };
}

// ---------------------------------------------------------------------------
// Reference material → content blocks
// ---------------------------------------------------------------------------

type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function imageMediaType(filename: string): ImageMediaType {
  switch (path.extname(filename).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/png";
  }
}

async function referenceContent(
  course: Course,
): Promise<{ blocks: BetaContentBlockParam[]; urls: string[] }> {
  const blocks: BetaContentBlockParam[] = [];
  const urls: string[] = [];
  for (const item of course.reference) {
    if (item.type === "url") {
      urls.push(item.name);
      continue;
    }
    if (!item.storedAs) continue;
    const filePath = path.join(referenceDir(course.id), item.storedAs);
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch (err) {
      console.error(`architect: failed to read reference ${filePath}:`, err);
      continue;
    }
    if (data.length === 0) {
      // An empty document/image block would 400 the whole request.
      console.error(`architect: skipping empty reference ${filePath}`);
      continue;
    }
    if (item.type === "pdf") {
      blocks.push({
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: data.toString("base64"),
        },
      });
    } else if (item.type === "image") {
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: imageMediaType(item.storedAs),
          data: data.toString("base64"),
        },
      });
    } else {
      blocks.push({
        type: "text",
        text: `Reference file "${item.name}":\n\n${data.toString("utf8")}`,
      });
    }
  }
  return { blocks, urls };
}

// ---------------------------------------------------------------------------
// Graph validation
// ---------------------------------------------------------------------------

/** Nodes not weakly connected to the rest of the graph (undirected BFS). */
function disconnectedNodes(nodes: CourseNode[], edges: Edge[]): CourseNode[] {
  const first = nodes[0];
  if (!first || nodes.length === 1) return [];
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    adj.get(e.fromId)?.push(e.toId);
    adj.get(e.toId)?.push(e.fromId);
  }
  const seen = new Set<string>([first.id]);
  const stack = [first.id];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const next of adj.get(cur) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return nodes.filter((n) => !seen.has(n.id));
}

/** Whether `fromId` can reach `toId` following directed edges. */
function reaches(edges: Edge[], fromId: string, toId: string): boolean {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.fromId) ?? [];
    list.push(e.toId);
    adj.set(e.fromId, list);
  }
  const seen = new Set<string>();
  const stack = [fromId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === toId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of adj.get(cur) ?? []) stack.push(next);
  }
  return false;
}

// ---------------------------------------------------------------------------
// generateCourse
// ---------------------------------------------------------------------------

export const generateCourse: GenerateCourseFn = async (
  courseId,
  hooks,
): Promise<GenerateCourseResult> => {
  const course = await readCourse(courseId);
  if (!course) {
    return {
      outcome: "error",
      error: `course ${courseId} not found`,
      usage: EMPTY_USAGE,
    };
  }

  const params = architectModelParams(course.architectConfig);
  const { blocks, urls } = await referenceContent(course);
  const kickoff = [
    `Topic: ${course.topic}`,
    urls.length > 0
      ? `Reference URLs (consult them via web_search):\n${urls.map((u) => `- ${u}`).join("\n")}`
      : null,
    blocks.length > 0
      ? "The attached reference material above is part of the course input — study it before designing."
      : null,
    "Build the full course now. Finish with finalize_course, or reject_request if the topic is infeasible.",
  ]
    .filter((s): s is string => s !== null)
    .join("\n\n");

  const messages: BetaMessageParam[] = [
    { role: "user", content: [...blocks, { type: "text", text: kickoff }] },
  ];

  let nodeCount = 0;
  let rejection: string | null = null;
  let overview: string | null = null;

  const tracker = combinedUsageTracker(hooks.usage);
  const pool = createRenderPool({
    courseId,
    signal: hooks.signal,
    onActivity: hooks.activity,
    onUsage: tracker.onRendererUsage,
  });
  const diagramFailuresReported = { value: false };

  const handlers: Record<string, ToolHandler> = {
    reject_request: (raw) => {
      const args = RejectArgs.parse(raw);
      rejection = args.reason;
      return { content: "ok", terminal: true };
    },
    create_node: async (raw) => {
      const args = CreateNodeArgs.parse(raw);
      const node = makeNode(args, null);
      await writeNode(courseId, node);
      nodeCount++;
      hooks.activity("node_created", `node ${nodeCount}: ${node.name}`);
      return { content: JSON.stringify({ nodeId: node.id }) };
    },
    add_edge: addEdgeHandler(courseId, null),
    request_diagram: requestDiagramHandler(courseId, pool, null),
    update_node: updateNodeHandler(courseId, null),
    finalize_course: async (raw) => {
      const args = FinalizeArgs.parse(raw);
      // Barrier: all queued renders settle before the graph is validated.
      const failureReport = await drainForTerminal(
        pool,
        "finalize_course",
        diagramFailuresReported,
      );
      if (failureReport !== null) {
        return { content: failureReport, isError: true };
      }
      const [nodes, fresh] = await Promise.all([
        listNodes(courseId),
        readCourse(courseId),
      ]);
      const problems: string[] = [];
      const consolidations = nodes.filter((n) => n.kind === "consolidation");
      if (consolidations.length !== 1) {
        problems.push(
          `the course must have exactly one consolidation node; it has ${consolidations.length}`,
        );
      }
      if (nodes.length - consolidations.length < 1) {
        problems.push("the course must have at least one concept node");
      }
      const disconnected = disconnectedNodes(nodes, fresh?.edges ?? []);
      if (disconnected.length > 0) {
        problems.push(
          `these nodes are not connected to the rest of the graph: ${disconnected
            .map((n) => `${n.id} (${n.name})`)
            .join(", ")} — add prerequisite edges`,
        );
      }
      if (problems.length > 0) {
        return {
          content: `cannot finalize yet:\n- ${problems.join("\n- ")}`,
          isError: true,
        };
      }
      await recomputeRecommendedOrder(courseId);
      overview = args.overview;
      return { content: "course finalized", terminal: true };
    },
  };

  const tools: BetaToolUnion[] = [
    {
      name: "reject_request",
      description:
        "Terminal: decline to build this course. Only for topics you do not know AND cannot derive from the reference material or web search. The reason is shown to the user.",
      input_schema: {
        type: "object",
        properties: {
          reason: { type: "string", description: "User-facing explanation." },
        },
        required: ["reason"],
      },
    },
    {
      name: "create_node",
      description:
        "Create a course node. Returns {nodeId}. For kind 'consolidation' (exactly one per course, the finale) pass problem as \"\" and put the synthesis/extensions/further-reading content in solutionScript.",
      input_schema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["concept", "consolidation"] },
          name: {
            type: "string",
            description: "Idiomatic real concept name (hidden until derived).",
          },
          problem: {
            type: "string",
            description:
              "SP-form problem statement (markdown). Never names the concept. Empty string for consolidation nodes.",
          },
          solutionScript: {
            type: "string",
            description:
              "Full reasoning script (markdown): derivation, real names, mapping to the real design, tradeoffs. Ground truth for the Judge; revealed once derived or skipped.",
          },
        },
        required: ["kind", "name", "problem", "solutionScript"],
      },
    },
    EDGE_TOOL,
    REQUEST_DIAGRAM_TOOL,
    UPDATE_NODE_TOOL,
    {
      name: "finalize_course",
      description:
        "Terminal: complete generation. Validates the graph (exactly one consolidation node, connected DAG) — returns an error describing what to fix if not ready.",
      input_schema: {
        type: "object",
        properties: {
          overview: {
            type: "string",
            description: "Short user-facing description of the course.",
          },
        },
        required: ["overview"],
      },
    },
    webSearchToolFor(params.model),
  ];

  let endTurnNudges = 0;
  const result = await runAgentLoop({
    model: params.model,
    system: ARCHITECT_GENERATE_SYSTEM,
    messages,
    tools,
    handlers,
    maxIterations: GENERATE_MAX_ITERATIONS,
    maxTokens: params.maxTokens,
    effort: params.effort,
    thinking: params.thinking,
    fallbackModels: params.fallbackModels,
    signal: hooks.signal,
    onActivity: hooks.activity,
    onUsage: tracker.onLoopUsage,
    // create_node reports "node_created" from its handler — don't double up.
    quietToolCalls: new Set(["create_node"]),
    onEndTurnWithoutTool: () => {
      if (endTurnNudges++ >= MAX_END_TURN_NUDGES) return null;
      hooks.activity("nudge", "nudged the architect to continue");
      return "Continue building the course with your tools. When it is complete call finalize_course; if the topic is infeasible call reject_request.";
    },
  });

  // Stragglers must settle before the run is reported done/failed/cancelled —
  // a render landing after e.g. a retry wiped the course would write to a
  // deleted node. Aborted jobs exit fast (they share hooks.signal).
  await pool.drain();
  const usage = tracker.total(result.usage);

  await writeTranscript(courseId, "generate-course", {
    system: ARCHITECT_GENERATE_SYSTEM,
    architectConfig: course.architectConfig ?? DEFAULT_ARCHITECT_CONFIG,
    messages: transcriptSafe(result.messages),
    outcome: result.outcome,
    terminalTool: result.terminalTool,
    error: result.error,
    usage,
    citations: result.citations,
  });

  // outcome "rejected" is reserved for an actual reject_request call — every
  // other non-finalized ending is a retryable failure, not a decline.
  if (rejection !== null) {
    return { outcome: "rejected", reason: rejection, usage };
  }
  if (overview !== null) {
    return { outcome: "finalized", overview, usage };
  }
  if (result.outcome === "aborted") {
    return { outcome: "cancelled", usage };
  }
  const error =
    result.outcome === "error"
      ? (result.error ?? "unknown agent error")
      : result.outcome === "refusal"
        ? 'the model refused to respond (stop_reason "refusal") even after server-side fallback — retry the generation'
        : result.outcome === "max_iterations"
          ? `architect exceeded ${GENERATE_MAX_ITERATIONS} iterations without finalizing`
          : 'architect ended its run (stop_reason "end_turn") without calling finalize_course or reject_request';
  return { outcome: "error", error, usage };
};

// ---------------------------------------------------------------------------
// decomposeNode
// ---------------------------------------------------------------------------

export const decomposeNode: DecomposeNodeFn = async (
  courseId,
  nodeId,
  decompositionReason,
  hooks,
): Promise<DecomposeNodeResult> => {
  const node = await readNode(courseId, nodeId);
  if (!node) {
    return {
      outcome: "error",
      error: `node ${nodeId} not found in course ${courseId}`,
      usage: EMPTY_USAGE,
    };
  }
  const [chat, summaries, course] = await Promise.all([
    readChat(courseId, nodeId),
    listSummaries(courseId),
    readCourse(courseId),
  ]);
  const params = architectModelParams(course?.architectConfig ?? null);
  const chatTranscript = renderTurns(activePath(chat));
  const summariesBlock = renderSummaries(summaries, "(none)");

  const kickoff = [
    `## The node being decomposed (id: ${node.id})`,
    `Name: ${node.name}`,
    `Problem:\n${node.problem}`,
    `Solution script (hidden from the learner; do not leak it into the new problems):\n${node.solution}`,
    `## Why decomposition was requested\n${decompositionReason}`,
    `## The learner's chat on this node (active path)\n${chatTranscript || "(empty)"}`,
    `## Summaries of nodes the learner has completed\n${summariesBlock}`,
    "Insert 1-4 simpler prerequisite nodes now, edge each terminal one into the decomposed node, then call decompose_done.",
  ].join("\n\n");

  const createdIds: string[] = [];
  const createdIdSet = new Set<string>();
  let done = false;

  const tracker = combinedUsageTracker(hooks.usage);
  const pool = createRenderPool({
    courseId,
    signal: hooks.signal,
    onActivity: hooks.activity,
    onUsage: tracker.onRendererUsage,
  });
  const diagramFailuresReported = { value: false };

  const handlers: Record<string, ToolHandler> = {
    create_node: async (raw) => {
      if (createdIds.length >= MAX_DECOMPOSE_NODES) {
        return {
          content: `you may insert at most ${MAX_DECOMPOSE_NODES} prerequisite nodes`,
          isError: true,
        };
      }
      const args = CreateConceptArgs.parse(raw);
      const created = makeNode({ ...args, kind: "concept" }, nodeId);
      await writeNode(courseId, created);
      createdIds.push(created.id);
      createdIdSet.add(created.id);
      hooks.activity("node_created", `inserted node: ${created.name}`);
      return { content: JSON.stringify({ nodeId: created.id }) };
    },
    add_edge: addEdgeHandler(courseId, {
      createdIds: createdIdSet,
      targetId: nodeId,
    }),
    request_diagram: requestDiagramHandler(courseId, pool, createdIdSet),
    update_node: updateNodeHandler(courseId, createdIdSet),
    decompose_done: async () => {
      if (createdIds.length === 0) {
        return {
          content: "you must create at least one prerequisite node first",
          isError: true,
        };
      }
      // Barrier: all queued renders settle before the subgraph is validated.
      const failureReport = await drainForTerminal(
        pool,
        "decompose_done",
        diagramFailuresReported,
      );
      if (failureReport !== null) {
        return { content: failureReport, isError: true };
      }
      const fresh = await readCourse(courseId);
      const edges = fresh?.edges ?? [];
      const stranded = createdIds.filter((id) => !reaches(edges, id, nodeId));
      if (stranded.length > 0) {
        return {
          content: `these inserted nodes have no edge path into the decomposed node ${nodeId}: ${stranded.join(", ")} — add the missing edges`,
          isError: true,
        };
      }
      await recomputeRecommendedOrder(courseId);
      done = true;
      return { content: "ok", terminal: true };
    },
  };

  const tools: BetaToolUnion[] = [
    {
      name: "create_node",
      description:
        "Create one simpler prerequisite concept node (1-4 total). Returns {nodeId}.",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Idiomatic real concept name." },
          problem: {
            type: "string",
            description:
              "SP-form problem statement, strictly simpler than the decomposed node's. Never names the concept.",
          },
          solutionScript: {
            type: "string",
            description: "Full reasoning script — Judge ground truth.",
          },
        },
        required: ["name", "problem", "solutionScript"],
      },
    },
    {
      ...EDGE_TOOL,
      description:
        'Add a prerequisite edge ("derive fromId before toId"). fromId must be a node you created; toId must be a node you created or the decomposed node.',
    },
    {
      ...REQUEST_DIAGRAM_TOOL,
      description:
        "Queue a diagram brief for concurrent rendering, for a node created in this run (other nodes are off-limits). kind 'problem' briefs must never depict or leak a solution. Render failures are reported at decompose_done.",
    },
    {
      ...UPDATE_NODE_TOOL,
      description:
        "Partially update a node created in this run (other nodes are off-limits).",
    },
    {
      name: "decompose_done",
      description:
        "Terminal: the prerequisite subgraph is complete. Validates that every inserted node has an edge path into the decomposed node.",
      input_schema: { type: "object", properties: {} },
    },
    webSearchToolFor(params.model),
  ];

  let endTurnNudges = 0;
  const result = await runAgentLoop({
    model: params.model,
    system: ARCHITECT_DECOMPOSE_SYSTEM,
    messages: [{ role: "user", content: kickoff }],
    tools,
    handlers,
    maxIterations: DECOMPOSE_MAX_ITERATIONS,
    maxTokens: params.maxTokens,
    effort: params.effort,
    thinking: params.thinking,
    fallbackModels: params.fallbackModels,
    signal: hooks.signal,
    onActivity: hooks.activity,
    onUsage: tracker.onLoopUsage,
    // create_node reports "node_created" from its handler — don't double up.
    quietToolCalls: new Set(["create_node"]),
    onEndTurnWithoutTool: () => {
      if (endTurnNudges++ >= MAX_END_TURN_NUDGES) return null;
      hooks.activity("nudge", "nudged the architect to continue");
      return "Finish the prerequisite subgraph with your tools, then call decompose_done.";
    },
  });

  // Settle stragglers BEFORE any rollback below — a render landing after
  // deleteNodes would fail against the deleted node (or worse, resurrect it).
  await pool.drain();
  const usage = tracker.total(result.usage);

  await writeTranscript(courseId, `decompose-${nodeId}`, {
    system: ARCHITECT_DECOMPOSE_SYSTEM,
    architectConfig: course?.architectConfig ?? DEFAULT_ARCHITECT_CONFIG,
    messages: transcriptSafe(result.messages),
    outcome: result.outcome,
    terminalTool: result.terminalTool,
    error: result.error,
    usage,
    citations: result.citations,
  });

  if (done) {
    return { outcome: "done", insertedNodeIds: createdIds, usage };
  }
  // Cancelled or failed before decompose_done: the prerequisite nodes/edges
  // written so far were never linked into the live graph (decompositionState
  // stays null), so roll them back to leave the course as it was.
  if (createdIds.length > 0) {
    await deleteNodes(courseId, createdIds);
  }
  if (result.outcome === "aborted") {
    return { outcome: "cancelled", usage };
  }
  const error =
    result.outcome === "error"
      ? (result.error ?? "unknown agent error")
      : result.outcome === "refusal"
        ? "the model declined to decompose this node"
        : result.outcome === "max_iterations"
          ? `architect exceeded ${DECOMPOSE_MAX_ITERATIONS} iterations without calling decompose_done`
          : "architect ended its run without calling decompose_done";
  return { outcome: "error", error, usage };
};
