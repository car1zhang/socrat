import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  ArchitectConfigSchema,
  ChatTreeSchema,
  ChatTurnSchema,
  CourseSchema,
  CourseNodeSchema,
  JobSchema,
  SummarySchema,
  type ArchitectConfig,
  type ChatTree,
  type ChatTurn,
  type Course,
  type CourseNode,
  type Edge,
  type Job,
  type Summary,
  type Usage,
} from "@socrat/shared";
import { db, DATA_DIR } from "./db.js";

export { DATA_DIR };

const coursesDir = path.join(DATA_DIR, "courses");

export function courseDir(courseId: string): string {
  return path.join(coursesDir, courseId);
}
export function referenceDir(courseId: string): string {
  return path.join(courseDir(courseId), "reference");
}
export function transcriptsDir(courseId: string): string {
  return path.join(courseDir(courseId), "transcripts");
}

export function newId(): string {
  return randomUUID().slice(0, 8);
}

export function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Row ↔ object mapping
//
// better-sqlite3 is synchronous and Node is single-threaded, so a transaction
// can never interleave with another query — the old per-path promise locks
// are gone. Entities are re-validated through the shared zod schemas on read,
// preserving the old readJson corruption guard for JSON columns.
// ---------------------------------------------------------------------------

const txn = <T>(fn: () => T): T => db.transaction(fn)();

function parseEntity<S extends z.ZodType>(
  schema: S,
  value: unknown,
  what: string,
): z.infer<S> {
  try {
    return schema.parse(value) as z.infer<S>;
  } catch (err) {
    throw new Error(
      `Stored ${what} is corrupt or does not match its schema. ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/** Usage ↔ five numeric columns; usage is null iff all five are NULL. */
type UsageCols = {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_creation_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
};

function usageToCols(u: Usage | null): UsageCols {
  return {
    input_tokens: u?.inputTokens ?? null,
    output_tokens: u?.outputTokens ?? null,
    cache_creation_tokens: u?.cacheCreationInputTokens ?? null,
    cache_read_tokens: u?.cacheReadInputTokens ?? null,
    cost_usd: u?.costUsd ?? null,
  };
}

function usageFromCols(row: UsageCols): Usage | null {
  if (row.input_tokens === null) return null;
  return {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens ?? 0,
    cacheCreationInputTokens: row.cache_creation_tokens ?? 0,
    cacheReadInputTokens: row.cache_read_tokens ?? 0,
    costUsd: row.cost_usd ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Course manifest (courses + edges + reference_items rows)
// ---------------------------------------------------------------------------

type CourseRow = {
  id: string;
  topic: string;
  status: string;
  rejection_reason: string | null;
  architect_config: string | null;
  overview: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * Lenient read of the stored architect config: a value that no longer
 * validates (corrupt JSON, or a model since dropped from AgentModelSchema)
 * degrades to null (= default config) instead of making the course — and
 * with it the whole course list — unreadable.
 */
function architectConfigFromCol(raw: string | null): ArchitectConfig | null {
  if (raw === null) return null;
  try {
    return ArchitectConfigSchema.parse(JSON.parse(raw));
  } catch {
    console.error(`ignoring invalid stored architect_config: ${raw}`);
    return null;
  }
}

function getCourseSync(courseId: string): Course | null {
  const row = db
    .prepare("SELECT * FROM courses WHERE id = ?")
    .get(courseId) as CourseRow | undefined;
  if (!row) return null;
  const edges = db
    .prepare(
      "SELECT from_id, to_id FROM edges WHERE course_id = ? ORDER BY position",
    )
    .all(courseId) as Array<{ from_id: string; to_id: string }>;
  const reference = db
    .prepare(
      "SELECT id, type, name, bytes, stored_as FROM reference_items WHERE course_id = ? ORDER BY position",
    )
    .all(courseId) as Array<{
    id: string;
    type: string;
    name: string;
    bytes: number | null;
    stored_as: string | null;
  }>;
  return parseEntity(
    CourseSchema,
    {
      id: row.id,
      topic: row.topic,
      status: row.status,
      rejectionReason: row.rejection_reason,
      architectConfig: architectConfigFromCol(row.architect_config),
      overview: row.overview,
      edges: edges.map((e) => ({ fromId: e.from_id, toId: e.to_id })),
      reference: reference.map((r) => ({
        id: r.id,
        type: r.type,
        name: r.name,
        bytes: r.bytes,
        storedAs: r.stored_as,
      })),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    `course ${courseId}`,
  );
}

/** Upsert the course row and wholly replace its edges/reference rows. */
function putCourseSync(course: Course): void {
  db.prepare(
    `INSERT INTO courses (id, topic, status, rejection_reason, architect_config, overview, created_at, updated_at)
     VALUES (@id, @topic, @status, @rejectionReason, @architectConfig, @overview, @createdAt, @updatedAt)
     ON CONFLICT(id) DO UPDATE SET
       topic = excluded.topic, status = excluded.status,
       rejection_reason = excluded.rejection_reason,
       architect_config = excluded.architect_config,
       overview = excluded.overview, created_at = excluded.created_at,
       updated_at = excluded.updated_at`,
  ).run({
    id: course.id,
    topic: course.topic,
    status: course.status,
    rejectionReason: course.rejectionReason,
    architectConfig:
      course.architectConfig === null
        ? null
        : JSON.stringify(course.architectConfig),
    overview: course.overview,
    createdAt: course.createdAt,
    updatedAt: course.updatedAt,
  });
  db.prepare("DELETE FROM edges WHERE course_id = ?").run(course.id);
  const insertEdge = db.prepare(
    "INSERT INTO edges (course_id, from_id, to_id, position) VALUES (?, ?, ?, ?)",
  );
  for (const [i, e] of course.edges.entries()) {
    insertEdge.run(course.id, e.fromId, e.toId, i);
  }
  db.prepare("DELETE FROM reference_items WHERE course_id = ?").run(course.id);
  const insertRef = db.prepare(
    `INSERT INTO reference_items (course_id, id, type, name, bytes, stored_as, position)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [i, r] of course.reference.entries()) {
    insertRef.run(course.id, r.id, r.type, r.name, r.bytes, r.storedAs, i);
  }
}

export async function readCourse(courseId: string): Promise<Course | null> {
  return getCourseSync(courseId);
}

export async function writeCourse(course: Course): Promise<void> {
  txn(() => putCourseSync({ ...course, updatedAt: nowIso() }));
}

/** Read-modify-write a course in one transaction. */
export async function updateCourse(
  courseId: string,
  fn: (course: Course) => Course,
): Promise<Course> {
  return txn(() => {
    const course = getCourseSync(courseId);
    if (!course) throw new Error(`course ${courseId} not found`);
    const next = { ...fn(course), updatedAt: nowIso() };
    putCourseSync(next);
    return next;
  });
}

export async function listCourseIds(): Promise<string[]> {
  const rows = db
    .prepare("SELECT id FROM courses ORDER BY created_at, id")
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

type NodeRow = {
  course_id: string;
  id: string;
  kind: string;
  name: string;
  problem: string;
  solution: string;
  status: string;
  recommended_order: number | null;
  judge_config: string | null;
  diagrams: string;
  inserted_by: string | null;
  decomposition_state: string | null;
  created_at: string;
};

function nodeFromRow(row: NodeRow): CourseNode {
  return parseEntity(
    CourseNodeSchema,
    {
      id: row.id,
      kind: row.kind,
      name: row.name,
      problem: row.problem,
      solution: row.solution,
      status: row.status,
      recommendedOrder: row.recommended_order,
      judgeConfig:
        row.judge_config === null ? null : JSON.parse(row.judge_config),
      diagrams: JSON.parse(row.diagrams),
      insertedBy: row.inserted_by,
      decompositionState: row.decomposition_state,
      createdAt: row.created_at,
    },
    `node ${row.id} in course ${row.course_id}`,
  );
}

function getNodeSync(courseId: string, nodeId: string): CourseNode | null {
  const row = db
    .prepare("SELECT * FROM nodes WHERE course_id = ? AND id = ?")
    .get(courseId, nodeId) as NodeRow | undefined;
  return row ? nodeFromRow(row) : null;
}

function putNodeSync(courseId: string, node: CourseNode): void {
  db.prepare(
    `INSERT INTO nodes (course_id, id, kind, name, problem, solution, status,
       recommended_order, judge_config, diagrams, inserted_by, decomposition_state, created_at)
     VALUES (@courseId, @id, @kind, @name, @problem, @solution, @status,
       @recommendedOrder, @judgeConfig, @diagrams, @insertedBy, @decompositionState, @createdAt)
     ON CONFLICT(course_id, id) DO UPDATE SET
       kind = excluded.kind, name = excluded.name, problem = excluded.problem,
       solution = excluded.solution, status = excluded.status,
       recommended_order = excluded.recommended_order,
       judge_config = excluded.judge_config, diagrams = excluded.diagrams,
       inserted_by = excluded.inserted_by,
       decomposition_state = excluded.decomposition_state,
       created_at = excluded.created_at`,
  ).run({
    courseId,
    id: node.id,
    kind: node.kind,
    name: node.name,
    problem: node.problem,
    solution: node.solution,
    status: node.status,
    recommendedOrder: node.recommendedOrder,
    judgeConfig:
      node.judgeConfig === null ? null : JSON.stringify(node.judgeConfig),
    diagrams: JSON.stringify(node.diagrams),
    insertedBy: node.insertedBy,
    decompositionState: node.decompositionState,
    createdAt: node.createdAt,
  });
}

export async function readNode(
  courseId: string,
  nodeId: string,
): Promise<CourseNode | null> {
  return getNodeSync(courseId, nodeId);
}

export async function writeNode(
  courseId: string,
  node: CourseNode,
): Promise<void> {
  putNodeSync(courseId, node);
}

function updateNodeSync(
  courseId: string,
  nodeId: string,
  fn: (node: CourseNode) => CourseNode,
): CourseNode {
  const node = getNodeSync(courseId, nodeId);
  if (!node) throw new Error(`node ${nodeId} not found in course ${courseId}`);
  const next = fn(node);
  putNodeSync(courseId, next);
  return next;
}

export async function updateNode(
  courseId: string,
  nodeId: string,
  fn: (node: CourseNode) => CourseNode,
): Promise<CourseNode> {
  return txn(() => updateNodeSync(courseId, nodeId, fn));
}

export async function listNodes(courseId: string): Promise<CourseNode[]> {
  const rows = db
    .prepare(
      "SELECT * FROM nodes WHERE course_id = ? ORDER BY created_at, id",
    )
    .all(courseId) as NodeRow[];
  return rows.map(nodeFromRow);
}

/** Permanently delete a course: the on-disk dir (reference uploads +
 * transcripts) first, then the rows via FK cascade — if rm fails, nothing is
 * deleted and the call can simply be retried. Job records are pruned by the
 * caller, matching the old semantics. */
export async function deleteCourse(courseId: string): Promise<void> {
  await rm(courseDir(courseId), { recursive: true, force: true });
  db.prepare("DELETE FROM courses WHERE id = ?").run(courseId);
}

/**
 * Delete specific nodes and every edge touching them — used to roll back the
 * prerequisite nodes a decomposition wrote before it was cancelled or failed,
 * so a rejected decompose leaves the graph exactly as it was. Node deletion
 * cascades the nodes' chats/summaries; edges reference the course (not nodes),
 * so they are removed explicitly.
 */
export async function deleteNodes(
  courseId: string,
  nodeIds: string[],
): Promise<void> {
  if (nodeIds.length === 0) return;
  txn(() => {
    const placeholders = nodeIds.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM nodes WHERE course_id = ? AND id IN (${placeholders})`,
    ).run(courseId, ...nodeIds);
    db.prepare(
      `DELETE FROM edges WHERE course_id = ?
         AND (from_id IN (${placeholders}) OR to_id IN (${placeholders}))`,
    ).run(courseId, ...nodeIds, ...nodeIds);
    db.prepare("UPDATE courses SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      courseId,
    );
  });
}

/** Wipe all nodes, edges, chats, and summaries — used by retry-generation. */
export async function wipeCourseContent(courseId: string): Promise<void> {
  txn(() => {
    // Cascades chats, chat_turns, and summaries.
    db.prepare("DELETE FROM nodes WHERE course_id = ?").run(courseId);
    db.prepare("DELETE FROM edges WHERE course_id = ?").run(courseId);
    db.prepare("UPDATE courses SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      courseId,
    );
  });
}

// ---------------------------------------------------------------------------
// Edges / DAG integrity
// ---------------------------------------------------------------------------

/** True if adding `candidate` to `edges` would create a cycle. */
function wouldCreateCycle(edges: Edge[], candidate: Edge): boolean {
  if (candidate.fromId === candidate.toId) return true;
  // Cycle exists iff toId can already reach fromId.
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.fromId) ?? [];
    list.push(e.toId);
    adj.set(e.fromId, list);
  }
  const stack = [candidate.toId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === candidate.fromId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of adj.get(cur) ?? []) stack.push(next);
  }
  return false;
}

/**
 * Add a prerequisite edge, validating both endpoints exist and acyclicity —
 * all inside one transaction (the old file store had a read-then-write gap
 * here). Throws with a message suitable for returning to the Architect as a
 * tool error result.
 */
export async function addEdge(courseId: string, edge: Edge): Promise<void> {
  txn(() => {
    if (!getNodeSync(courseId, edge.fromId)) {
      throw new Error(`fromId ${edge.fromId} does not exist`);
    }
    if (!getNodeSync(courseId, edge.toId)) {
      throw new Error(`toId ${edge.toId} does not exist`);
    }
    const course = getCourseSync(courseId);
    if (!course) throw new Error(`course ${courseId} not found`);
    if (
      course.edges.some((e) => e.fromId === edge.fromId && e.toId === edge.toId)
    ) {
      return; // idempotent
    }
    if (wouldCreateCycle(course.edges, edge)) {
      throw new Error(`edge ${edge.fromId} -> ${edge.toId} would create a cycle`);
    }
    db.prepare(
      "INSERT INTO edges (course_id, from_id, to_id, position) VALUES (?, ?, ?, ?)",
    ).run(courseId, edge.fromId, edge.toId, course.edges.length);
    db.prepare("UPDATE courses SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      courseId,
    );
  });
}

/**
 * Longest-path-from-roots layering; returns nodeId -> layer (0-based).
 * Also the layout basis for the web DAG viewer (computed there separately).
 */
function layerNodes(
  nodeIds: string[],
  edges: Edge[],
): Map<string, number> {
  const layer = new Map<string, number>();
  const indegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) {
    indegree.set(id, 0);
    layer.set(id, 0);
  }
  for (const e of edges) {
    if (!indegree.has(e.fromId) || !indegree.has(e.toId)) continue;
    indegree.set(e.toId, (indegree.get(e.toId) ?? 0) + 1);
    const list = adj.get(e.fromId) ?? [];
    list.push(e.toId);
    adj.set(e.fromId, list);
  }
  const queue = nodeIds.filter((id) => (indegree.get(id) ?? 0) === 0);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      layer.set(next, Math.max(layer.get(next)!, layer.get(cur)! + 1));
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  return layer;
}

/**
 * Recompute recommendedOrder for every node: topological, consolidation last,
 * ties broken by createdAt. One transaction, N row updates.
 */
export async function recomputeRecommendedOrder(
  courseId: string,
): Promise<void> {
  txn(() => {
    const course = getCourseSync(courseId);
    if (!course) throw new Error(`course ${courseId} not found`);
    const rows = db
      .prepare("SELECT * FROM nodes WHERE course_id = ? ORDER BY created_at, id")
      .all(courseId) as NodeRow[];
    const nodes = rows.map(nodeFromRow);
    const layers = layerNodes(
      nodes.map((n) => n.id),
      course.edges,
    );
    const sorted = [...nodes].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "consolidation" ? 1 : -1;
      const la = layers.get(a.id) ?? 0;
      const lb = layers.get(b.id) ?? 0;
      if (la !== lb) return la - lb;
      return a.createdAt.localeCompare(b.createdAt);
    });
    const update = db.prepare(
      "UPDATE nodes SET recommended_order = ? WHERE course_id = ? AND id = ?",
    );
    for (const [i, node] of sorted.entries()) {
      if (node.recommendedOrder !== i + 1) {
        update.run(i + 1, courseId, node.id);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Chats (chats row per node + chat_turns rows; array order via position)
// ---------------------------------------------------------------------------

type TurnRow = UsageCols & {
  course_id: string;
  node_id: string;
  id: string;
  parent_id: string | null;
  role: string;
  content: string;
  verdict: string | null;
  diagrams: string;
  citations: string;
  model: string | null;
  created_at: string;
  position: number;
};

function turnFromRow(row: TurnRow): ChatTurn {
  return parseEntity(
    ChatTurnSchema,
    {
      id: row.id,
      parentId: row.parent_id,
      role: row.role,
      content: row.content,
      verdict: row.verdict,
      diagrams: JSON.parse(row.diagrams),
      citations: JSON.parse(row.citations),
      usage: usageFromCols(row),
      model: row.model,
      createdAt: row.created_at,
    },
    `chat turn ${row.id} on node ${row.node_id}`,
  );
}

function getChatSync(courseId: string, nodeId: string): ChatTree {
  const chatRow = db
    .prepare("SELECT active_id FROM chats WHERE course_id = ? AND node_id = ?")
    .get(courseId, nodeId) as { active_id: string | null } | undefined;
  if (!chatRow) return { nodeId, turns: [], activeId: null };
  const turns = (
    db
      .prepare(
        "SELECT * FROM chat_turns WHERE course_id = ? AND node_id = ? ORDER BY position",
      )
      .all(courseId, nodeId) as TurnRow[]
  ).map(turnFromRow);
  return parseEntity(
    ChatTreeSchema,
    { nodeId, turns, activeId: chatRow.active_id },
    `chat for node ${nodeId}`,
  );
}

export async function readChat(
  courseId: string,
  nodeId: string,
): Promise<ChatTree> {
  return getChatSync(courseId, nodeId);
}

const insertTurnSql = `
  INSERT INTO chat_turns (course_id, node_id, id, parent_id, role, content,
    verdict, diagrams, citations, input_tokens, output_tokens,
    cache_creation_tokens, cache_read_tokens, cost_usd, model, created_at, position)
  VALUES (@courseId, @nodeId, @id, @parentId, @role, @content,
    @verdict, @diagrams, @citations, @input_tokens, @output_tokens,
    @cache_creation_tokens, @cache_read_tokens, @cost_usd, @model, @createdAt, @position)`;

function turnParams(
  courseId: string,
  nodeId: string,
  turn: ChatTurn,
  position: number,
) {
  return {
    courseId,
    nodeId,
    id: turn.id,
    parentId: turn.parentId,
    role: turn.role,
    content: turn.content,
    verdict: turn.verdict,
    diagrams: JSON.stringify(turn.diagrams),
    citations: JSON.stringify(turn.citations),
    ...usageToCols(turn.usage),
    model: turn.model,
    createdAt: turn.createdAt,
    position,
  };
}

/**
 * Read-modify-write the chat tree. The chats row is created lazily on first
 * write; turns are synced by id (turns are append-only in practice, so this
 * is normally pure INSERTs — the untouched ones are the same object refs the
 * callback received and skip on the identity check).
 */
function updateChatSync(
  courseId: string,
  nodeId: string,
  fn: (chat: ChatTree) => ChatTree,
): ChatTree {
  const chat = getChatSync(courseId, nodeId);
  const next = fn(chat);
  db.prepare(
    `INSERT INTO chats (course_id, node_id, active_id) VALUES (?, ?, ?)
     ON CONFLICT(course_id, node_id) DO UPDATE SET active_id = excluded.active_id`,
  ).run(courseId, nodeId, next.activeId);

  const before = new Map(chat.turns.map((t) => [t.id, t]));
  const after = new Set(next.turns.map((t) => t.id));
  const insert = db.prepare(insertTurnSql);
  const del = db.prepare(
    "DELETE FROM chat_turns WHERE course_id = ? AND node_id = ? AND id = ?",
  );
  for (const [i, turn] of next.turns.entries()) {
    const prev = before.get(turn.id);
    if (!prev) {
      insert.run(turnParams(courseId, nodeId, turn, i));
    } else if (
      prev !== turn &&
      (JSON.stringify(turn) !== JSON.stringify(prev) ||
        chat.turns[i]?.id !== turn.id)
    ) {
      del.run(courseId, nodeId, turn.id);
      insert.run(turnParams(courseId, nodeId, turn, i));
    }
  }
  for (const id of before.keys()) {
    if (!after.has(id)) del.run(courseId, nodeId, id);
  }
  return next;
}

export async function updateChat(
  courseId: string,
  nodeId: string,
  fn: (chat: ChatTree) => ChatTree,
): Promise<ChatTree> {
  return txn(() => updateChatSync(courseId, nodeId, fn));
}

/**
 * Mutate a node and its chat in ONE transaction (spec: a judge verdict
 * commits the turn pair, activeId move, and node status change atomically;
 * climb-back-up commits the reposed flip + system re-pose turn atomically).
 * nodeFn runs first so chatFn can depend on its outcome via closure.
 */
export async function updateNodeAndChat(
  courseId: string,
  nodeId: string,
  nodeFn: (node: CourseNode) => CourseNode,
  chatFn: (chat: ChatTree) => ChatTree,
): Promise<{ node: CourseNode; chat: ChatTree }> {
  return txn(() => {
    const node = updateNodeSync(courseId, nodeId, nodeFn);
    const chat = updateChatSync(courseId, nodeId, chatFn);
    return { node, chat };
  });
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

type SummaryRow = {
  course_id: string;
  node_id: string;
  text: string;
  created_at: string;
};

function summaryFromRow(row: SummaryRow): Summary {
  return parseEntity(
    SummarySchema,
    { nodeId: row.node_id, text: row.text, createdAt: row.created_at },
    `summary for node ${row.node_id}`,
  );
}

export async function readSummary(
  courseId: string,
  nodeId: string,
): Promise<Summary | null> {
  const row = db
    .prepare("SELECT * FROM summaries WHERE course_id = ? AND node_id = ?")
    .get(courseId, nodeId) as SummaryRow | undefined;
  return row ? summaryFromRow(row) : null;
}

export async function writeSummary(
  courseId: string,
  summary: Summary,
): Promise<void> {
  db.prepare(
    `INSERT INTO summaries (course_id, node_id, text, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(course_id, node_id) DO UPDATE SET
       text = excluded.text, created_at = excluded.created_at`,
  ).run(courseId, summary.nodeId, summary.text, summary.createdAt);
}

export async function listSummaries(courseId: string): Promise<Summary[]> {
  const rows = db
    .prepare(
      "SELECT * FROM summaries WHERE course_id = ? ORDER BY created_at, node_id",
    )
    .all(courseId) as SummaryRow[];
  return rows.map(summaryFromRow);
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

type JobRow = UsageCols & {
  id: string;
  seq: number;
  type: string;
  status: string;
  course_id: string;
  node_id: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

function jobFromRow(row: JobRow): Job {
  return parseEntity(
    JobSchema,
    {
      id: row.id,
      type: row.type,
      status: row.status,
      courseId: row.course_id,
      nodeId: row.node_id,
      error: row.error,
      usage: usageFromCols(row),
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    },
    `job ${row.id}`,
  );
}

function listJobsSync(): Job[] {
  const rows = db
    .prepare("SELECT * FROM jobs ORDER BY seq")
    .all() as JobRow[];
  return rows.map(jobFromRow);
}

export async function listJobs(): Promise<Job[]> {
  return listJobsSync();
}

/**
 * Whole-ledger read-modify-write, preserving the old jobs.json contract
 * (callers append, map, and filter the full array). The table is rewritten
 * per call — job counts are tiny and mutations are rare.
 */
export async function updateJobs(fn: (jobs: Job[]) => Job[]): Promise<Job[]> {
  return txn(() => {
    const next = fn(listJobsSync());
    db.prepare("DELETE FROM jobs").run();
    const insert = db.prepare(
      `INSERT INTO jobs (id, seq, type, status, course_id, node_id, error,
         input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
         cost_usd, created_at, started_at, finished_at)
       VALUES (@id, @seq, @type, @status, @courseId, @nodeId, @error,
         @input_tokens, @output_tokens, @cache_creation_tokens,
         @cache_read_tokens, @cost_usd, @createdAt, @startedAt, @finishedAt)`,
    );
    for (const [i, job] of next.entries()) {
      insert.run({
        id: job.id,
        seq: i,
        type: job.type,
        status: job.status,
        courseId: job.courseId,
        nodeId: job.nodeId,
        error: job.error,
        ...usageToCols(job.usage),
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      });
    }
    return next;
  });
}

// ---------------------------------------------------------------------------
// Cost aggregates (spec D3/D6: plain SUMs over numeric columns; the only SQL
// cost logic in the app — costs.ts shapes these into DTOs)
// ---------------------------------------------------------------------------

/** Judge spend per node across ALL branches: SUM(cost_usd) grouped by node. */
export async function judgeUsdPerNode(
  courseId: string,
): Promise<Record<string, number>> {
  const rows = db
    .prepare(
      `SELECT node_id, SUM(cost_usd) AS usd FROM chat_turns
       WHERE course_id = ? AND cost_usd IS NOT NULL GROUP BY node_id`,
    )
    .all(courseId) as Array<{ node_id: string; usd: number }>;
  return Object.fromEntries(rows.map((r) => [r.node_id, r.usd]));
}

/** Architect decompose_node spend per targeted node. */
export async function architectUsdPerNode(
  courseId: string,
): Promise<Record<string, number>> {
  const rows = db
    .prepare(
      `SELECT node_id, SUM(cost_usd) AS usd FROM jobs
       WHERE course_id = ? AND type = 'decompose_node'
         AND node_id IS NOT NULL AND cost_usd IS NOT NULL
       GROUP BY node_id`,
    )
    .all(courseId) as Array<{ node_id: string; usd: number }>;
  return Object.fromEntries(rows.map((r) => [r.node_id, r.usd]));
}

export type JobCostTotals = {
  generationUsd: number;
  decompositionUsd: number;
};

/** Architect job spend for a course, split by job type. */
export async function jobUsdByType(
  courseId: string,
): Promise<JobCostTotals> {
  const rows = db
    .prepare(
      `SELECT type, SUM(cost_usd) AS usd FROM jobs
       WHERE course_id = ? AND cost_usd IS NOT NULL GROUP BY type`,
    )
    .all(courseId) as Array<{ type: string; usd: number }>;
  let generationUsd = 0;
  let decompositionUsd = 0;
  for (const r of rows) {
    if (r.type === "generate_course") generationUsd = r.usd;
    else if (r.type === "decompose_node") decompositionUsd = r.usd;
  }
  return { generationUsd, decompositionUsd };
}

/** Total course spend: every job plus every chat turn. */
export async function courseCostUsd(courseId: string): Promise<number> {
  const jobs = db
    .prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM jobs WHERE course_id = ?",
    )
    .get(courseId) as { usd: number };
  const turns = db
    .prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM chat_turns WHERE course_id = ?",
    )
    .get(courseId) as { usd: number };
  return jobs.usd + turns.usd;
}

// ---------------------------------------------------------------------------
// Transcripts (debugging — filesystem, append-only, one file per agent run)
// ---------------------------------------------------------------------------

export async function writeTranscript(
  courseId: string,
  label: string,
  payload: unknown,
): Promise<void> {
  const dir = transcriptsDir(courseId);
  await mkdir(dir, { recursive: true });
  const file = path.join(
    dir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.json`,
  );
  await writeFile(file, JSON.stringify(payload, null, 2), "utf8");
}
