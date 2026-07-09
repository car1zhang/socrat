import { z } from "zod";
import type {
  BetaMessageParam,
  BetaThinkingConfigParam,
  BetaTool,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { NO_EFFORT_MODELS, VerdictSchema, type Verdict } from "@socrat/shared";
import {
  listSummaries,
  readNode,
  writeTranscript,
} from "../courseStore.js";
import type { JudgeTurnOutput, RunJudgeTurnFn } from "./types.js";
import {
  runAgentLoop,
  svgError,
  transcriptSafe,
  webSearchToolFor,
  type ToolHandler,
} from "./loop.js";
import { buildJudgeSystem } from "./prompts.js";

const JUDGE_MAX_TOKENS = 24000; // sonnet-5 high thinks at length too
const JUDGE_MAX_ITERATIONS = 8;
const MAX_VERDICT_NUDGES = 2;

const VerdictArgs = z.object({
  kind: VerdictSchema,
  message: z.string().min(1),
  diagrams: z.array(z.string()).optional(),
  decompositionReason: z.string().optional(),
});

const VERDICT_TOOL: BetaTool = {
  name: "verdict",
  description:
    "Deliver your response for this turn. Call exactly once per turn — the message is the only thing the learner sees.",
  // Streams input_json_delta fragments as they generate, so the message
  // field can be surfaced live via JudgeTurnInput.onDelta.
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["correct", "not_quite", "decompose"],
        description:
          "correct: the attempt solves the problem (reveals the solution). not_quite: partial/stuck/wrong — keep deriving. decompose: insert simpler prerequisite nodes.",
      },
      message: {
        type: "string",
        description: "Your user-facing reply (markdown).",
      },
      diagrams: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional inline SVG strings rendered with the message. Use liberally for counterexamples, timelines, and state sketches — never the un-derived solution.",
      },
      decompositionReason: {
        type: "string",
        description:
          "Required when kind is 'decompose': exactly which insight is missing, written for the Architect.",
      },
    },
    required: ["kind", "message"],
  },
};

interface CapturedVerdict {
  kind: Verdict;
  message: string;
  diagrams: string[];
  decompositionReason: string | null;
}

const JSON_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * Incremental extractor for the verdict tool's "message" string field:
 * accumulates streamed partial JSON, finds `"message":"`, then decodes the
 * string value as it grows and emits only newly-completed characters. An
 * escape (or surrogate pair) split across fragments is buffered until whole.
 * A `null` fragment marks a fresh verdict block (rare retry) and resets.
 * Exported for testing.
 */
export function messageDeltaScanner(
  onDelta: (text: string) => void,
): (toolName: string, partialJson: string | null) => void {
  let buf = "";
  let pos = 0;
  let inMessage = false;
  let done = false;

  return (toolName, partialJson) => {
    if (toolName !== "verdict") return;
    if (partialJson === null) {
      buf = "";
      pos = 0;
      inMessage = false;
      done = false;
      return;
    }
    if (done) return;
    buf += partialJson;
    if (!inMessage) {
      const m = /"message"\s*:\s*"/.exec(buf);
      if (!m) return;
      inMessage = true;
      pos = m.index + m[0].length;
    }
    let out = "";
    while (pos < buf.length) {
      const ch = buf[pos]!;
      if (ch === '"') {
        done = true;
        break;
      }
      if (ch !== "\\") {
        out += ch;
        pos += 1;
        continue;
      }
      const esc = buf[pos + 1];
      if (esc === undefined) break; // escape split across fragments — wait
      if (esc !== "u") {
        out += JSON_ESCAPES[esc] ?? esc;
        pos += 2;
        continue;
      }
      if (pos + 6 > buf.length) break; // \uXXXX incomplete — wait
      const code = Number.parseInt(buf.slice(pos + 2, pos + 6), 16);
      if (Number.isNaN(code)) {
        pos += 6;
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        // High surrogate: never emit it alone — wait for its pair.
        if (pos + 12 > buf.length) break;
        if (buf.slice(pos + 6, pos + 8) === "\\u") {
          const low = Number.parseInt(buf.slice(pos + 8, pos + 12), 16);
          out += String.fromCharCode(code, Number.isNaN(low) ? 0xfffd : low);
          pos += 12;
        } else {
          out += "�";
          pos += 6;
        }
        continue;
      }
      out += String.fromCharCode(code);
      pos += 6;
    }
    if (out !== "") {
      try {
        onDelta(out);
      } catch {
        // display hint only — never break the run
      }
    }
  };
}

export const runJudgeTurn: RunJudgeTurnFn = async (
  input,
): Promise<JudgeTurnOutput> => {
  const node = await readNode(input.courseId, input.nodeId);
  if (!node) {
    throw new Error(`node ${input.nodeId} not found in course ${input.courseId}`);
  }
  const summaries = await listSummaries(input.courseId);
  const system = buildJudgeSystem(node, summaries);

  const messages: BetaMessageParam[] = [];
  for (const turn of input.history) {
    if (turn.content === "") continue; // empty text blocks 400 the request
    if (turn.role === "system") {
      messages.push({ role: "user", content: `[system note] ${turn.content}` });
    } else if (turn.role === "user") {
      messages.push({ role: "user", content: turn.content });
    } else {
      messages.push({ role: "assistant", content: turn.content });
    }
  }
  messages.push({ role: "user", content: input.userContent });
  // The API requires the conversation to open with a user turn.
  if (messages[0]?.role === "assistant") {
    messages.unshift({
      role: "user",
      content: "[system note] The derivation conversation begins.",
    });
  }

  let captured: CapturedVerdict | null = null;
  const handlers: Record<string, ToolHandler> = {
    verdict: (raw) => {
      const args = VerdictArgs.parse(raw);
      if (args.kind === "decompose" && !args.decompositionReason) {
        return {
          content: "decompositionReason is required when kind is 'decompose'",
          isError: true,
        };
      }
      // Invalid SVGs are dropped silently — the message still goes through.
      const diagrams = (args.diagrams ?? []).filter((d) => svgError(d) === null);
      captured = {
        kind: args.kind,
        message: args.message,
        diagrams,
        decompositionReason:
          args.kind === "decompose" ? (args.decompositionReason ?? null) : null,
      };
      return { content: "ok", terminal: true };
    },
  };

  const { model, effort: configuredEffort } = input.judgeConfig;
  const effort =
    configuredEffort !== null && !NO_EFFORT_MODELS.includes(model)
      ? configuredEffort
      : null;
  // fable-5 (always-on) and sonnet-5 (adaptive) must not receive a thinking
  // param; haiku doesn't support one; opus-4-8 opts into adaptive thinking.
  const thinking: BetaThinkingConfigParam | undefined =
    model === "claude-opus-4-8" ? { type: "adaptive" } : undefined;

  let nudges = 0;
  const result = await runAgentLoop({
    model,
    system,
    messages,
    tools: [VERDICT_TOOL, webSearchToolFor(model)],
    handlers,
    maxIterations: JUDGE_MAX_ITERATIONS,
    maxTokens: JUDGE_MAX_TOKENS,
    effort,
    thinking,
    onEndTurnWithoutTool: () =>
      nudges++ < MAX_VERDICT_NUDGES
        ? "You must call the verdict tool with your response."
        : null,
    onToolInputJson: input.onDelta
      ? messageDeltaScanner(input.onDelta)
      : undefined,
  });

  await writeTranscript(input.courseId, `judge-${input.nodeId}`, {
    system,
    messages: transcriptSafe(result.messages),
    outcome: result.outcome,
    error: result.error,
    usage: result.usage,
    citations: result.citations,
    judgeConfig: input.judgeConfig,
  });

  if (result.outcome === "error") {
    throw new Error(result.error ?? "judge turn failed");
  }
  if (result.outcome === "refusal") {
    throw new Error(
      "the judge model refused to respond — retry, or switch the judge model",
    );
  }
  // Cast defeats TS narrowing `captured` to null across the handler closure.
  const verdict = captured as CapturedVerdict | null;
  if (!verdict) {
    throw new Error("the judge did not produce a verdict — retry");
  }

  return {
    verdict: verdict.kind,
    message: verdict.message,
    diagrams: verdict.diagrams,
    citations: result.citations,
    decompositionReason: verdict.decompositionReason,
    usage: result.usage,
    model,
  };
};
