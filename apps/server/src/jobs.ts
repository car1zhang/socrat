import {
  EMPTY_USAGE,
  isTerminal,
  MAX_ACTIVITY_EVENTS,
  type ActivityKind,
  type Job,
  type JobProgress,
  type JobStats,
  type JobType,
  type Usage,
} from "@socrat/shared";
import { decomposeNode, generateCourse } from "./agents/index.js";
import {
  DECOMPOSE_MAX_ITERATIONS,
  GENERATE_MAX_ITERATIONS,
} from "./agents/architect.js";
import type {
  ArchitectRunHooks,
  DecomposeNodeResult,
  GenerateCourseResult,
} from "./agents/types.js";
import { appendTurn } from "./chatTree.js";
import {
  listCourseIds,
  listJobs,
  listNodes,
  newId,
  nowIso,
  readCourse,
  readNode,
  readSummary,
  updateCourse,
  updateJobs,
  updateNode,
  updateNodeAndChat,
} from "./courseStore.js";
import { broadcast } from "./sse.js";

/**
 * In-process FIFO job runner: one job at a time, records persisted to
 * jobs.json via updateJobs. The queue itself is in-memory — on restart,
 * recoverOrphanedJobs marks anything still queued/running as failed and the
 * UI offers retry.
 */

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const queue: Job[] = [];

/**
 * The one running job: its abort controller, live progress view, and a
 * promise that settles only after its terminal status is written (so
 * cancel/delete can await full settlement).
 */
interface ActiveRun {
  job: Job;
  controller: AbortController;
  progress: JobProgress;
  done: Promise<void>;
}
let current: ActiveRun | null = null;

function statsOf(progress: JobProgress): JobStats {
  const { activity: _activity, ...stats } = progress;
  return stats;
}

/**
 * Append a feed line to the run's ring buffer and broadcast it, with current
 * stats attached so clients never render stale counters.
 */
function emitActivity(run: ActiveRun, kind: ActivityKind, label: string): void {
  if (kind === "node_created") run.progress.nodesCreated++;
  const event = { id: newId(), kind, label, at: nowIso() };
  run.progress.activity.push(event);
  if (run.progress.activity.length > MAX_ACTIVITY_EVENTS) {
    run.progress.activity.shift();
  }
  broadcast({
    type: "job.progress",
    courseId: run.progress.courseId,
    message: label,
    event,
    stats: statsOf(run.progress),
  });
}

/** Per-iteration usage/counter update — stats only, no feed line. */
function emitStats(run: ActiveRun, usageSoFar: Usage, iteration: number): void {
  run.progress.usageSoFar = usageSoFar;
  run.progress.iteration = iteration;
  broadcast({
    type: "job.progress",
    courseId: run.progress.courseId,
    message: `iteration ${iteration}/${run.progress.maxIterations}`,
    stats: statsOf(run.progress),
  });
}

function hooksFor(run: ActiveRun): ArchitectRunHooks {
  return {
    activity: (kind, label) => emitActivity(run, kind, label),
    usage: (usageSoFar, iteration) => emitStats(run, usageSoFar, iteration),
    signal: run.controller.signal,
  };
}

/** Live snapshot of the course's RUNNING job (null while merely queued). */
export function getJobProgress(courseId: string): JobProgress | null {
  return current !== null && current.job.courseId === courseId
    ? current.progress
    : null;
}

/** Decompose reasons ride alongside the queue (not part of JobSchema). */
const decomposeReasons = new Map<string, string>();

export async function enqueueGenerateCourse(courseId: string): Promise<Job> {
  return enqueue("generate_course", courseId, null, null);
}

export async function enqueueDecomposeNode(
  courseId: string,
  nodeId: string,
  reason: string,
): Promise<Job> {
  return enqueue("decompose_node", courseId, nodeId, reason);
}

/** True if a decompose job for this node is currently queued or running. */
export async function hasPendingDecompose(
  courseId: string,
  nodeId: string,
): Promise<boolean> {
  const jobs = await listJobs();
  return jobs.some(
    (j) =>
      j.type === "decompose_node" &&
      j.courseId === courseId &&
      j.nodeId === nodeId &&
      (j.status === "queued" || j.status === "running"),
  );
}

async function enqueue(
  type: JobType,
  courseId: string,
  nodeId: string | null,
  reason: string | null,
): Promise<Job> {
  const job: Job = {
    id: newId(),
    type,
    status: "queued",
    courseId,
    nodeId,
    error: null,
    usage: null,
    createdAt: nowIso(),
    startedAt: null,
    finishedAt: null,
  };
  if (reason !== null) decomposeReasons.set(job.id, reason);
  await updateJobs((jobs) => [...jobs, job]);
  queue.push(job);
  pump();
  return job;
}

function pump(): void {
  if (current !== null) return;
  const job = queue.shift();
  if (!job) return;
  const run: ActiveRun = {
    job,
    controller: new AbortController(),
    progress: {
      jobId: job.id,
      type: job.type,
      courseId: job.courseId,
      nodeId: job.nodeId,
      startedAt: nowIso(),
      iteration: 0,
      maxIterations:
        job.type === "generate_course"
          ? GENERATE_MAX_ITERATIONS
          : DECOMPOSE_MAX_ITERATIONS,
      nodesCreated: 0,
      usageSoFar: { ...EMPTY_USAGE },
      activity: [],
    },
    done: Promise.resolve(),
  };
  current = run;
  run.done = runJob(run)
    .catch((err) => {
      console.error(`job ${job.id} (${job.type}) crashed:`, err);
    })
    .finally(() => {
      current = null;
      pump();
    });
}

async function patchJob(jobId: string, patch: Partial<Job>): Promise<void> {
  await updateJobs((jobs) =>
    jobs.map((j) => (j.id === jobId ? { ...j, ...patch } : j)),
  );
}

async function runJob(run: ActiveRun): Promise<void> {
  const { job } = run;
  await patchJob(job.id, {
    status: "running",
    startedAt: run.progress.startedAt,
  });
  if (job.type === "generate_course") {
    await runGenerateCourse(run);
  } else {
    await runDecomposeNode(run);
  }
}

/**
 * Cancel the course's Architect jobs. Queued jobs are removed from the
 * in-memory queue and marked cancelled here (they never ran, so there is no
 * other writer); the running job is aborted and AWAITED — its terminal
 * status/usage is written by the runner, keeping one writer per state.
 * With `nodeId` set, only decompose jobs for that node are touched.
 * Returns whether anything was cancelled.
 */
export async function cancelCourseJobs(
  courseId: string,
  nodeId?: string,
): Promise<boolean> {
  const matches = (j: Job) =>
    j.courseId === courseId && (nodeId === undefined || j.nodeId === nodeId);

  const dequeued = queue.filter(matches);
  for (const job of dequeued) {
    queue.splice(queue.indexOf(job), 1);
    decomposeReasons.delete(job.id);
  }
  if (dequeued.length > 0) {
    const ids = new Set(dequeued.map((j) => j.id));
    await updateJobs((jobs) =>
      jobs.map((j) =>
        ids.has(j.id)
          ? { ...j, status: "cancelled" as const, finishedAt: nowIso() }
          : j,
      ),
    );
    // A dequeued decompose never ran, so no runner broadcast fires; nudge
    // clients (e.g. a node page showing "decomposition pending") to refetch.
    if (dequeued.some((j) => j.type === "decompose_node")) {
      broadcast({
        type: "job.progress",
        courseId,
        message: "Decomposition cancelled",
      });
    }
  }

  let abortedRunning = false;
  if (current !== null && matches(current.job)) {
    abortedRunning = true;
    current.controller.abort();
    await current.done;
  }

  // A dequeued generate job never ran, so the runner never got to write the
  // course status — settle it here (the running case is the runner's job).
  if (dequeued.some((j) => j.type === "generate_course")) {
    await updateCourse(courseId, (c) =>
      c.status === "generating" ? { ...c, status: "cancelled" } : c,
    );
    broadcast({ type: "course.cancelled", courseId });
  }

  return abortedRunning || dequeued.length > 0;
}

async function runGenerateCourse(run: ActiveRun): Promise<void> {
  const { job } = run;
  const { courseId } = job;
  let result: GenerateCourseResult;
  try {
    result = await generateCourse(courseId, hooksFor(run));
  } catch (err) {
    result = { outcome: "error", error: errorMessage(err), usage: EMPTY_USAGE };
  }

  if (result.outcome === "finalized") {
    const { overview, usage } = result;
    await updateCourse(courseId, (c) => ({
      ...c,
      status: "ready",
      overview,
      rejectionReason: null,
    }));
    await patchJob(job.id, { status: "done", usage, finishedAt: nowIso() });
    broadcast({ type: "course.ready", courseId });
  } else if (result.outcome === "rejected") {
    const { reason, usage } = result;
    await updateCourse(courseId, (c) => ({
      ...c,
      status: "rejected",
      rejectionReason: reason,
    }));
    await patchJob(job.id, { status: "done", usage, finishedAt: nowIso() });
    broadcast({ type: "course.rejected", courseId, reason });
  } else if (result.outcome === "cancelled") {
    // Partially created nodes stay on disk for inspection — retry wipes them.
    // Guard the status write like the dequeue path: only a still-generating
    // course flips to cancelled (defensive — a running generate is always
    // generating today, but this keeps the invariant local).
    const { usage } = result;
    await updateCourse(courseId, (c) =>
      c.status === "generating" ? { ...c, status: "cancelled" } : c,
    );
    await patchJob(job.id, {
      status: "cancelled",
      usage,
      finishedAt: nowIso(),
    });
    broadcast({ type: "course.cancelled", courseId });
  } else {
    const { error, usage } = result;
    await updateCourse(courseId, (c) => ({ ...c, status: "failed" }));
    await patchJob(job.id, {
      status: "failed",
      error,
      usage,
      finishedAt: nowIso(),
    });
    broadcast({ type: "course.failed", courseId, error });
  }
}

async function runDecomposeNode(run: ActiveRun): Promise<void> {
  const { job } = run;
  const { courseId } = job;
  const nodeId = job.nodeId;
  const reason = decomposeReasons.get(job.id) ?? "missing prerequisite";
  decomposeReasons.delete(job.id);
  if (nodeId === null) {
    await patchJob(job.id, {
      status: "failed",
      error: "decompose_node job has no nodeId",
      finishedAt: nowIso(),
    });
    return;
  }

  let result: DecomposeNodeResult;
  try {
    result = await decomposeNode(courseId, nodeId, reason, hooksFor(run));
  } catch (err) {
    result = { outcome: "error", error: errorMessage(err), usage: EMPTY_USAGE };
  }

  if (result.outcome === "done") {
    const { insertedNodeIds, usage } = result;
    await updateNode(courseId, nodeId, (n) => ({
      ...n,
      decompositionState: "pending",
    }));
    await patchJob(job.id, { status: "done", usage, finishedAt: nowIso() });
    broadcast({ type: "node.decomposed", courseId, nodeId, insertedNodeIds });
    // Degenerate case: if the Architect inserted nodes that are somehow
    // already terminal, climb back up right away (normally a no-op).
    for (const inserted of insertedNodeIds) {
      await runClimbBackUpCheck(courseId, inserted);
    }
  } else if (result.outcome === "cancelled") {
    // Node state untouched — inserted prerequisites (if any) stay on disk,
    // but decompositionState was never set, so the graph behaves as before.
    const { usage } = result;
    await patchJob(job.id, {
      status: "cancelled",
      usage,
      finishedAt: nowIso(),
    });
    broadcast({
      type: "job.progress",
      courseId,
      message: "Decomposition cancelled",
    });
  } else {
    // Node state untouched — the decompose button re-enables client-side.
    const { error, usage } = result;
    await patchJob(job.id, {
      status: "failed",
      error,
      usage,
      finishedAt: nowIso(),
    });
    broadcast({
      type: "job.progress",
      courseId,
      message: `Decomposition failed: ${error}`,
    });
  }
}

/**
 * Boot-time cleanup, called before listen: jobs interrupted by a restart are
 * failed, and courses they left stuck in "generating" are failed too (every
 * pending job was just failed, so any generating course is stuck). No SSE —
 * nobody is connected at boot.
 */
export async function recoverOrphanedJobs(): Promise<void> {
  await updateJobs((jobs) =>
    jobs.map((j) =>
      j.status === "queued" || j.status === "running"
        ? {
            ...j,
            status: "failed" as const,
            error: "server restarted",
            finishedAt: nowIso(),
          }
        : j,
    ),
  );
  for (const courseId of await listCourseIds()) {
    const course = await readCourse(courseId);
    if (course?.status !== "generating") continue;
    await updateCourse(courseId, (c) =>
      c.status === "generating" ? { ...c, status: "failed" } : c,
    );
  }
}

/**
 * Climb-back-up (spec §"Decomposition"): after any terminal transition of
 * `changedNodeId`, if it was inserted by decomposing a parent whose
 * decompositionState is "pending" and ALL nodes inserted for that parent are
 * now terminal, flip the parent to "reposed" and append a system turn to the
 * parent's chat re-posing the original problem enriched with the prerequisite
 * summaries.
 *
 * Exactly-once: the pending→reposed flip is re-checked inside the
 * updateNodeAndChat callback (this function is the only writer of
 * decompositionState="reposed"), and the flip and the chat append commit in
 * the same store transaction.
 */
export async function runClimbBackUpCheck(
  courseId: string,
  changedNodeId: string,
): Promise<void> {
  const changed = await readNode(courseId, changedNodeId);
  if (!changed || changed.insertedBy === null) return;
  const parentId = changed.insertedBy;
  const parent = await readNode(courseId, parentId);
  if (!parent || parent.decompositionState !== "pending") return;

  const inserted = (await listNodes(courseId)).filter(
    (n) => n.insertedBy === parentId,
  );
  if (inserted.length === 0 || !inserted.every((n) => isTerminal(n.status))) {
    return;
  }

  // Built before the transaction (summary reads are async); wasted only if a
  // concurrent call won the flip, in which case the append below is skipped.
  const bullets: string[] = [];
  for (const n of inserted) {
    const summary = await readSummary(courseId, n.id);
    bullets.push(summary ? `- **${n.name}**: ${summary.text}` : `- **${n.name}**`);
  }
  const content = [
    "[Back to the original problem]",
    "",
    "You've now established:",
    "",
    bullets.join("\n"),
    "",
    "With that in place, the original problem again:",
    "",
    parent.problem,
  ].join("\n");

  let flipped = false;
  await updateNodeAndChat(
    courseId,
    parentId,
    (n) => {
      if (n.decompositionState !== "pending") return n;
      flipped = true;
      return { ...n, decompositionState: "reposed" };
    },
    (chat) =>
      flipped
        ? appendTurn(chat, chat.activeId, {
            role: "system",
            content,
            verdict: null,
            diagrams: [],
            citations: [],
            usage: null,
            model: null,
          }).tree
        : chat,
  );
}
