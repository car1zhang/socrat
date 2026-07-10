import { z } from "zod";
import type { BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  addUsage,
  EMPTY_USAGE,
  type ActivityKind,
  type Usage,
} from "@socrat/shared";
import { newId, readNode, updateNode, writeTranscript } from "../courseStore.js";
import { runAgentLoop, svgError, transcriptSafe } from "./loop.js";
import { DIAGRAM_RENDERER_SYSTEM } from "./prompts.js";

/**
 * Diagram render pool: the Architect describes diagrams as briefs
 * (request_diagram) and this pool turns each brief into a validated inline
 * SVG with a sonnet-5 micro-loop, concurrently and off the Architect's
 * critical path. Terminal tools call drain() as a barrier; failures are
 * reported there so the Architect can re-request or accept the gap.
 */

export const RequestDiagramArgs = z.object({
  nodeId: z.string(),
  kind: z.enum(["problem", "solution"]),
  title: z.string().min(1),
  brief: z.string().min(1),
  animation: z.string().nullable().optional(),
  caption: z.string().optional(),
});
export type RequestDiagram = z.infer<typeof RequestDiagramArgs>;

export interface DiagramFailure {
  nodeId: string;
  title: string;
  reason: string;
}

/** Result of one drain(): renders completed and failures NOT yet reported
 * by an earlier drain (each failure is surfaced exactly once). */
export interface RenderReport {
  rendered: number;
  failures: DiagramFailure[];
}

export interface RenderPoolOptions {
  courseId: string;
  signal?: AbortSignal;
  onActivity: (kind: ActivityKind, label: string) => void;
  /** Called with the usage DELTA of each finished render. */
  onUsage: (delta: Usage) => void;
}

export interface RenderPool {
  /** Fire-and-forget: enqueue a render job and return immediately. */
  enqueue(args: RequestDiagram): void;
  /** Barrier: resolve once every enqueued job has settled. */
  drain(): Promise<RenderReport>;
}

const RENDERER_MODEL = "claude-sonnet-5";
const RENDERER_EFFORT = "high" as const;
const RENDERER_MAX_TOKENS = 32000; // granular animated SVGs run long
const MAX_SUBMIT_ATTEMPTS = 3;
// Attempts + a nudge or two; the loop is terminal on the 3rd submission.
const RENDERER_MAX_ITERATIONS = 6;
const MAX_CONCURRENT_RENDERS = 4;

const SUBMIT_TOOL: BetaTool = {
  name: "submit_diagram",
  description:
    "Submit the final inline SVG for this brief. Validation errors come back as tool errors — fix and resubmit.",
  input_schema: {
    type: "object",
    properties: {
      svg: {
        type: "string",
        description:
          "Inline SVG. Must start with <svg and include a viewBox; use currentColor; no scripts, event handlers, foreignObject, or external references.",
      },
    },
    required: ["svg"],
  },
};

const SubmitArgs = z.object({ svg: z.string() });

/** Prompt-facing render of one brief plus its node context. Problem-kind
 * briefs deliberately exclude the concept name and solution script, so a
 * problem diagram cannot leak the solution by construction. */
function renderKickoff(
  args: RequestDiagram,
  node: { name: string; problem: string; solution: string },
): string {
  const parts = [
    `## Diagram brief: ${args.title}`,
    `Kind: ${args.kind}`,
    args.brief,
    args.animation
      ? `## Animation (one loop cycle)\n${args.animation}`
      : "This diagram is static — do not animate it.",
    `## Node context (for grounding only — draw what the brief says, nothing more)`,
    `Problem statement:\n${node.problem || "(consolidation node — no problem statement)"}`,
  ];
  if (args.kind === "solution") {
    parts.push(
      `Concept name: ${node.name}`,
      `Solution script:\n${node.solution}`,
    );
  }
  parts.push("Design the SVG now and submit it with submit_diagram.");
  return parts.join("\n\n");
}

export function createRenderPool(opts: RenderPoolOptions): RenderPool {
  const { courseId, signal } = opts;

  let running = 0;
  const waiting: Array<() => void> = [];
  const settled: Array<Promise<void>> = [];

  let rendered = 0;
  let unreportedFailures: DiagramFailure[] = [];

  const acquire = async (): Promise<void> => {
    if (running < MAX_CONCURRENT_RENDERS) {
      running++;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
  };
  const release = (): void => {
    running--;
    waiting.shift()?.();
  };

  // Display hooks must never break a render (mirrors loop.ts's convention).
  const activity = (kind: ActivityKind, label: string): void => {
    try {
      opts.onActivity(kind, label);
    } catch {
      // ignore
    }
  };
  const usage = (delta: Usage): void => {
    try {
      opts.onUsage(delta);
    } catch {
      // ignore
    }
  };

  const fail = (args: RequestDiagram, reason: string): void => {
    unreportedFailures.push({ nodeId: args.nodeId, title: args.title, reason });
    activity("diagram_failed", `diagram failed: ${args.title}`);
  };

  const runJob = async (args: RequestDiagram): Promise<void> => {
    await acquire();
    try {
      if (signal?.aborted) return; // cancelled runs report nothing
      const node = await readNode(courseId, args.nodeId);
      if (!node) {
        fail(args, `node ${args.nodeId} no longer exists`);
        return;
      }

      let svg: string | null = null;
      let attempts = 0;
      const result = await runAgentLoop({
        model: RENDERER_MODEL,
        system: DIAGRAM_RENDERER_SYSTEM,
        messages: [{ role: "user", content: renderKickoff(args, node) }],
        tools: [SUBMIT_TOOL],
        handlers: {
          submit_diagram: (raw) => {
            const { svg: candidate } = SubmitArgs.parse(raw);
            attempts++;
            const err = svgError(candidate);
            if (err === null) {
              svg = candidate;
              return { content: "ok", terminal: true };
            }
            if (attempts >= MAX_SUBMIT_ATTEMPTS) {
              return { content: err, isError: true, terminal: true };
            }
            return { content: `${err} — fix and resubmit`, isError: true };
          },
        },
        maxIterations: RENDERER_MAX_ITERATIONS,
        maxTokens: RENDERER_MAX_TOKENS,
        effort: RENDERER_EFFORT,
        signal,
        onEndTurnWithoutTool: () =>
          "Submit the SVG with submit_diagram (or fix the last validation error and resubmit).",
      });
      usage(result.usage);

      await writeTranscript(courseId, `diagram-${args.nodeId}-${newId()}`, {
        system: DIAGRAM_RENDERER_SYSTEM,
        brief: args,
        messages: transcriptSafe(result.messages),
        outcome: result.outcome,
        error: result.error,
        usage: result.usage,
      });

      if (result.outcome === "aborted" || signal?.aborted) return;
      if (svg === null) {
        fail(
          args,
          result.outcome === "error"
            ? (result.error ?? "unknown renderer error")
            : `no valid SVG after ${attempts} attempt(s)`,
        );
        return;
      }
      const svgFinal: string = svg;
      const brief = args.animation
        ? `${args.brief}\n\nAnimation: ${args.animation}`
        : args.brief;
      await updateNode(courseId, args.nodeId, (n) => ({
        ...n,
        diagrams: [
          ...n.diagrams,
          {
            id: newId(),
            kind: args.kind,
            svg: svgFinal,
            caption: args.caption ?? null,
            brief,
          },
        ],
      }));
      rendered++;
      activity("diagram_rendered", `diagram: ${args.title}`);
    } catch (err) {
      // updateNode on a deleted node, unexpected API errors, ...
      fail(args, err instanceof Error ? err.message : String(err));
    } finally {
      release();
    }
  };

  return {
    enqueue(args: RequestDiagram): void {
      settled.push(
        runJob(args).catch((err) => {
          // runJob catches its own errors; this is a belt-and-braces guard so
          // drain() can never reject.
          console.error("diagram render job crashed:", err);
        }),
      );
    },
    async drain(): Promise<RenderReport> {
      // Jobs cannot enqueue jobs, but drain during an in-flight batch should
      // still settle everything present when the last await finishes.
      while (settled.length > 0) {
        const batch = settled.splice(0, settled.length);
        await Promise.all(batch);
      }
      const failures = unreportedFailures;
      unreportedFailures = [];
      const report = { rendered, failures };
      rendered = 0;
      return report;
    },
  };
}

/** Shared accumulator wiring: combines the Architect loop's cumulative usage
 * with renderer deltas so hooks.usage always sees one total ledger. */
export function combinedUsageTracker(
  emit: (usageSoFar: Usage, iteration: number) => void,
): {
  onLoopUsage: (usageSoFar: Usage, iteration: number) => void;
  onRendererUsage: (delta: Usage) => void;
  total: (loopUsage: Usage) => Usage;
} {
  let loopUsage: Usage = { ...EMPTY_USAGE };
  let rendererUsage: Usage = { ...EMPTY_USAGE };
  let lastIteration = 0;
  return {
    onLoopUsage: (usageSoFar, iteration) => {
      loopUsage = usageSoFar;
      lastIteration = iteration;
      emit(addUsage(loopUsage, rendererUsage), iteration);
    },
    onRendererUsage: (delta) => {
      rendererUsage = addUsage(rendererUsage, delta);
      emit(addUsage(loopUsage, rendererUsage), lastIteration);
    },
    total: (finalLoopUsage) => addUsage(finalLoopUsage, rendererUsage),
  };
}
