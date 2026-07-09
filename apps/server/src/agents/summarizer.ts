import { computeCostUsd, type Usage } from "@socrat/shared";
import {
  nowIso,
  readChat,
  readNode,
  writeSummary,
  writeTranscript,
} from "../courseStore.js";
import { activePath, inactiveTurns } from "../chatTree.js";
import type { SummarizeNodeFn } from "./types.js";
import { getClient } from "./loop.js";
import { renderTurns, SUMMARIZER_SYSTEM } from "./prompts.js";

const SUMMARIZER_MODEL = "claude-haiku-4-5";
const SUMMARIZER_MAX_TOKENS = 1024;

/**
 * Summarize a terminal node for future agent context. Fire-and-forget:
 * never throws — agents tolerate missing summaries.
 */
export const summarizeNode: SummarizeNodeFn = async (courseId, nodeId) => {
  try {
    const node = await readNode(courseId, nodeId);
    if (!node) {
      console.error(`summarizer: node ${nodeId} not found in ${courseId}`);
      return;
    }
    const chat = await readChat(courseId, nodeId);
    const main = renderTurns(activePath(chat));
    const tangents = renderTurns(inactiveTurns(chat));

    const prompt = [
      `Node: ${node.name}`,
      `Outcome: ${node.status === "revealed" ? "the learner skipped this node (solution revealed directly)" : "the learner derived the solution"}`,
      `Problem:\n${node.problem}`,
      `Solution script (the concept's ground truth):\n${node.solution}`,
      `Main chat path:\n${main || "(no chat — likely skipped immediately)"}`,
      tangents
        ? `Tangent-branch turns (off the main path):\n${tangents}`
        : null,
      "Write the ~100-word summary now.",
    ]
      .filter((s): s is string => s !== null)
      .join("\n\n");

    const resp = await getClient().messages.create({
      model: SUMMARIZER_MODEL,
      max_tokens: SUMMARIZER_MAX_TOKENS,
      system: SUMMARIZER_SYSTEM,
      messages: [{ role: "user", content: prompt }],
    });

    const text = resp.content
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n")
      .trim();
    if (!text) {
      console.error(`summarizer: empty response for node ${nodeId}`);
      return;
    }

    await writeSummary(courseId, { nodeId, text, createdAt: nowIso() });

    const usage: Usage = {
      inputTokens: resp.usage.input_tokens,
      outputTokens: resp.usage.output_tokens,
      cacheCreationInputTokens: resp.usage.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: resp.usage.cache_read_input_tokens ?? 0,
      costUsd: 0,
    };
    usage.costUsd = computeCostUsd(SUMMARIZER_MODEL, usage);
    await writeTranscript(courseId, `summarize-${nodeId}`, {
      system: SUMMARIZER_SYSTEM,
      prompt,
      summary: text,
      usage,
    });
  } catch (err) {
    console.error(`summarizer: failed for node ${nodeId} in ${courseId}:`, err);
  }
};
