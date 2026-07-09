import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaThinkingConfigParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  computeCostUsd,
  EMPTY_USAGE,
  MODEL_PRICING,
  type ActivityKind,
  type Citation,
  type Effort,
  type Usage,
} from "@socrat/shared";

/**
 * Shared pluto-style agent loop (port of pluto/local/agent/agent.go):
 * streamed responses, bounded iterations, client-tool dispatch, server-side
 * web_search with citation capture, history sanitization before replay, and
 * a per-run usage/cost ledger. Terminal tools (finalize_course, verdict, ...)
 * play pluto's send_message role: the handler captures the payload, the loop
 * answers "ok" and ends.
 */

let _client: Anthropic | null = null;

/** Lazy singleton so importing this module never requires ANTHROPIC_API_KEY. */
export function getClient(): Anthropic {
  _client ??= new Anthropic();
  return _client;
}

export interface ToolHandlerResult {
  /** tool_result content returned to the model. */
  content: string;
  isError?: boolean;
  /** End the run after answering this tool call. */
  terminal?: boolean;
}

export type ToolHandler = (
  input: unknown,
) => ToolHandlerResult | Promise<ToolHandlerResult>;

export interface AgentLoopOptions {
  model: string;
  system: string;
  /** Initial messages; the loop works on a copy. */
  messages: BetaMessageParam[];
  tools: BetaToolUnion[];
  handlers: Record<string, ToolHandler>;
  maxIterations: number;
  maxTokens: number;
  /** Sent as output_config.effort when set. Never pass for haiku. */
  effort?: Effort | null;
  /** Omit entirely for models where the default is correct (fable/sonnet/haiku). */
  thinking?: BetaThinkingConfigParam;
  /** Server-side fallback model ids; adds the fallback beta when non-empty. */
  fallbackModels?: string[];
  /**
   * Called when the model ends its turn without calling any client tool.
   * Return a user message to continue the loop with, or null to stop.
   */
  onEndTurnWithoutTool?: () => string | null;
  /**
   * Live streaming hook for CLIENT tool_use input: called with `null` when a
   * tool_use block starts (marking a fresh input for that tool), then with
   * each raw input_json_delta fragment. Exceptions are swallowed — display
   * hints must never break the run.
   */
  onToolInputJson?: (toolName: string, partialJson: string | null) => void;
  /**
   * Live activity hook, derived from stream events: client tool_use starts
   * ("tool_call"), thinking blocks ("thinking" — a placeholder at block
   * start, since e.g. fable-5 then streams nothing until the block ends,
   * plus one blurb of the first ~THINKING_BLURB_CHARS chars on models whose
   * thinking text streams; opaque blocks get the placeholder only), and
   * completed web_search inputs ("web_search", with the query). Exceptions
   * are swallowed — display hints must never break the run.
   */
  onActivity?: (kind: ActivityKind, label: string) => void;
  /** Tool names whose start should NOT emit a "tool_call" activity — for
   * tools that report a richer event from their handler (e.g. create_node →
   * "node_created"), so the feed shows one line, not two. */
  quietToolCalls?: Set<string>;
  /**
   * Called after each API response with the accumulated usage ledger and the
   * 1-based count of completed iterations. Exceptions are swallowed.
   */
  onUsage?: (usageSoFar: Usage, iteration: number) => void;
  /** Aborting ends the run with outcome "aborted" (kills the in-flight
   * stream; also checked between iterations). */
  signal?: AbortSignal;
}

export interface AgentLoopResult {
  outcome:
    | "terminal"
    | "end_turn"
    | "refusal"
    | "max_iterations"
    | "aborted"
    | "error";
  /** Name of the terminal tool that ended the run, if any. */
  terminalTool: string | null;
  /** Set when outcome === "error". */
  error: string | null;
  usage: Usage;
  citations: Citation[];
  /** Full sanitized message array (for transcripts). */
  messages: BetaMessageParam[];
}

const FALLBACK_BETA = "server-side-fallback-2026-06-01";

/** Max length of a "thinking" activity blurb. */
const THINKING_BLURB_CHARS = 200;

function thinkingBlurb(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > THINKING_BLURB_CHARS
    ? `${oneLine.slice(0, THINKING_BLURB_CHARS)}…`
    : oneLine;
}

/** The server-side web_search tool variant supported by `model`. */
export function webSearchToolFor(model: string): BetaToolUnion {
  if (model === "claude-haiku-4-5") {
    return { type: "web_search_20250305", name: "web_search" };
  }
  return { type: "web_search_20260209", name: "web_search" };
}

function downgradeWebSearch(tools: BetaToolUnion[]): BetaToolUnion[] {
  return tools.map((t) =>
    "type" in t && t.type === "web_search_20260209"
      ? ({ type: "web_search_20250305", name: "web_search" } as BetaToolUnion)
      : t,
  );
}

function hasNewerWebSearch(tools: BetaToolUnion[]): boolean {
  return tools.some((t) => "type" in t && t.type === "web_search_20260209");
}

/**
 * Validation for model-generated inline SVG. Returns an error message, or
 * null when the string is acceptable.
 */
export function svgError(svg: string): string | null {
  const trimmed = svg.trim();
  if (!trimmed.startsWith("<svg")) return 'svg must start with "<svg"';
  if (/<script\b/i.test(trimmed)) {
    return "svg must not contain <script> elements";
  }
  // "/", quotes, and "<" are attribute separators too (<svg/onload=...>).
  if (/[\s"'/<]on[a-z]+\s*=/i.test(trimmed)) {
    return "svg must not contain inline event handlers (on*= attributes)";
  }
  if (/javascript\s*:/i.test(trimmed)) {
    return "svg must not contain javascript: URLs";
  }
  if (/<foreignObject\b/i.test(trimmed)) {
    return "svg must not contain <foreignObject> elements";
  }
  return null;
}

/**
 * Within-run replay must echo the assistant message VERBATIM: on models with
 * signed thinking blocks (fable-5 always, sonnet-5 adaptive) removing sibling
 * blocks (server_tool_use, web_search_tool_result) or rebuilding text blocks
 * counts as modifying the thinking blocks and the API 400s. Pluto's
 * sanitizeForAPI stripping is only for history rebuilt across runs/models —
 * here that history comes from plain ChatTurns, so no sanitize path exists.
 */
function verbatimAssistant(msg: BetaMessage): BetaMessageParam {
  return {
    role: "assistant",
    content: msg.content as unknown as BetaContentBlockParam[],
  };
}

function collectCitations(
  msg: BetaMessage,
  citations: Citation[],
  seen: Set<string>,
): void {
  for (const block of msg.content) {
    if (block.type !== "text" || !block.citations) continue;
    for (const c of block.citations) {
      if (c.type !== "web_search_result_location" || !c.url) continue;
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      citations.push({
        title: c.title ?? c.url,
        url: c.url,
        citedText: c.cited_text,
      });
    }
  }
}

/**
 * Replace large opaque payloads (base64 reference material, encrypted
 * web-search content replayed verbatim) before a message array hits a
 * transcript file.
 */
export function transcriptSafe(messages: BetaMessageParam[]): unknown {
  const OPAQUE_KEYS = new Set(["data", "encrypted_content", "encrypted_index"]);
  return JSON.parse(
    JSON.stringify(messages, (key, value) =>
      OPAQUE_KEYS.has(key) && typeof value === "string" && value.length > 2048
        ? `<${value.length} chars omitted>`
        : value,
    ),
  );
}

export async function runAgentLoop(
  opts: AgentLoopOptions,
): Promise<AgentLoopResult> {
  const messages: BetaMessageParam[] = [...opts.messages];
  let tools = [...opts.tools];
  let webSearchDowngraded = false;
  // web_search_20260209 runs server-side code execution; when a response
  // leaves pending code-execution tool uses, follow-up requests in the run
  // must reuse the same container or the API 400s.
  let containerId: string | null = null;

  const citations: Citation[] = [];
  const citationSeen = new Set<string>();
  const rawUsage = { ...EMPTY_USAGE };

  const callModel = async (): Promise<BetaMessage> => {
    const buildParams = () => ({
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages,
      tools,
      ...(containerId ? { container: containerId } : {}),
      ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.fallbackModels?.length
        ? {
            betas: [FALLBACK_BETA],
            // Not yet in the SDK's typed surface; passes through the body.
            fallbacks: opts.fallbackModels.map((m) => ({ model: m })),
          }
        : {}),
    });
    const openStream = () => {
      const stream = getClient().beta.messages.stream(buildParams(), {
        signal: opts.signal,
      });
      const onJson = opts.onToolInputJson;
      const onActivity = opts.onActivity;
      if (onJson || onActivity) {
        let currentTool: string | null = null;
        // web_search input accumulates so the query can be shown on stop
        let serverTool: { name: string; json: string } | null = null;
        // one blurb per thinking block, emitted at the char cap or block end
        let thinking: { text: string; emitted: boolean } | null = null;
        stream.on("streamEvent", (event) => {
          try {
            if (event.type === "content_block_start") {
              const block = event.content_block;
              currentTool = block.type === "tool_use" ? block.name : null;
              serverTool =
                block.type === "server_tool_use"
                  ? { name: block.name, json: "" }
                  : null;
              thinking = block.type === "thinking"
                ? { text: "", emitted: false }
                : null;
              if (thinking !== null) {
                // Real liveness signal: fable-5 sends this within seconds,
                // then nothing until the (possibly minutes-long) block ends.
                onActivity?.("thinking", "thinking…");
              }
              if (currentTool !== null) {
                onJson?.(currentTool, null);
                if (!opts.quietToolCalls?.has(currentTool)) {
                  onActivity?.("tool_call", currentTool);
                }
              }
            } else if (event.type === "content_block_delta") {
              if (event.delta.type === "input_json_delta") {
                if (currentTool !== null) {
                  onJson?.(currentTool, event.delta.partial_json);
                }
                if (serverTool !== null) {
                  serverTool.json += event.delta.partial_json;
                }
              } else if (
                event.delta.type === "thinking_delta" &&
                thinking !== null &&
                !thinking.emitted
              ) {
                thinking.text += event.delta.thinking;
                if (thinking.text.length >= THINKING_BLURB_CHARS) {
                  thinking.emitted = true;
                  onActivity?.("thinking", thinkingBlurb(thinking.text));
                }
              }
            } else if (event.type === "content_block_stop") {
              if (thinking && !thinking.emitted && thinking.text.trim() !== "") {
                onActivity?.("thinking", thinkingBlurb(thinking.text));
              }
              if (serverTool?.name === "web_search") {
                let query: string | null = null;
                try {
                  const input: unknown = JSON.parse(serverTool.json);
                  if (
                    typeof input === "object" &&
                    input !== null &&
                    "query" in input &&
                    typeof input.query === "string"
                  ) {
                    query = input.query;
                  }
                } catch {
                  // unparseable input — fall through to the bare label
                }
                onActivity?.(
                  "web_search",
                  query ? `web_search: ${query}` : "web_search",
                );
              }
              currentTool = null;
              serverTool = null;
              thinking = null;
            }
          } catch {
            // display hints must never break the run
          }
        });
      }
      return stream;
    };
    try {
      return await openStream().finalMessage();
    } catch (err) {
      if (
        !webSearchDowngraded &&
        err instanceof Anthropic.APIError &&
        err.status === 400 &&
        /web_search/i.test(err.message) &&
        hasNewerWebSearch(tools)
      ) {
        webSearchDowngraded = true;
        tools = downgradeWebSearch(tools);
        return await openStream().finalMessage();
      }
      throw err;
    }
  };

  const finish = (
    outcome: AgentLoopResult["outcome"],
    terminalTool: string | null = null,
    error: string | null = null,
  ): AgentLoopResult => ({
    outcome,
    terminalTool,
    error,
    usage: { ...rawUsage },
    citations,
    messages,
  });

  try {
    for (let iter = 0; iter < opts.maxIterations; iter++) {
      if (opts.signal?.aborted) return finish("aborted");
      const resp = await callModel();
      if (resp.container?.id) containerId = resp.container.id;

      rawUsage.inputTokens += resp.usage.input_tokens;
      rawUsage.outputTokens += resp.usage.output_tokens;
      rawUsage.cacheCreationInputTokens +=
        resp.usage.cache_creation_input_tokens ?? 0;
      rawUsage.cacheReadInputTokens += resp.usage.cache_read_input_tokens ?? 0;
      // The server-side fallback can serve a different (possibly dated) model
      // id than requested — price by longest matching pricing-table prefix.
      const costModel =
        Object.keys(MODEL_PRICING).find((m) => resp.model.startsWith(m)) ??
        opts.model;
      rawUsage.costUsd += computeCostUsd(costModel, {
        inputTokens: resp.usage.input_tokens,
        outputTokens: resp.usage.output_tokens,
        cacheCreationInputTokens: resp.usage.cache_creation_input_tokens ?? 0,
        cacheReadInputTokens: resp.usage.cache_read_input_tokens ?? 0,
      });
      try {
        opts.onUsage?.({ ...rawUsage }, iter + 1);
      } catch {
        // display hints must never break the run
      }

      // Whole-chain refusal (even after server-side fallback) ends the run.
      if (resp.stop_reason === "refusal") return finish("refusal");

      collectCitations(resp, citations, citationSeen);

      // A paused server-tool turn resumes by replaying the message verbatim.
      if (resp.stop_reason === "pause_turn") {
        messages.push(verbatimAssistant(resp));
        continue;
      }

      // The API rejects empty assistant content.
      if (resp.content.length > 0) {
        messages.push(verbatimAssistant(resp));
      }

      // A max_tokens cutoff can truncate tool inputs mid-JSON; never execute
      // those — fail each call so the model retries it intact.
      const truncated = resp.stop_reason === "max_tokens";

      const toolResults: BetaToolResultBlockParam[] = [];
      let terminalTool: string | null = null;
      for (const block of resp.content) {
        if (block.type !== "tool_use") continue;
        const handler = opts.handlers[block.name];
        let result: ToolHandlerResult;
        if (truncated) {
          result = {
            content:
              "your response was cut off by the max_tokens limit and this tool call may be incomplete — it was not executed; retry it (more concisely)",
            isError: true,
          };
        } else if (terminalTool !== null) {
          // A terminal tool ends the run; later calls in the same response
          // must not mutate anything (e.g. create_node after finalize_course).
          result = {
            content: `ignored: the run was already ended by ${terminalTool}`,
            isError: true,
          };
        } else if (!handler) {
          result = { content: `unknown tool: ${block.name}`, isError: true };
        } else {
          try {
            result = await handler(block.input);
          } catch (err) {
            result = {
              content: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        }
        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: result.content,
          is_error: result.isError ?? false,
        });
        if (result.terminal && terminalTool === null) terminalTool = block.name;
      }

      if (toolResults.length > 0) {
        messages.push({ role: "user", content: toolResults });
        if (terminalTool !== null) return finish("terminal", terminalTool);
        continue;
      }

      // A turn cut off mid-thinking cannot be rescued by a nudge (replaying
      // the truncated turn just restarts the reasoning) — fail fast instead.
      if (truncated) {
        return finish(
          "error",
          null,
          `hit max_tokens (${opts.maxTokens}) mid-response (stop_reason "max_tokens") with no tool call — raise the per-iteration token cap and retry`,
        );
      }

      // Ended the turn with no client tool call — nudge or stop.
      const nudge = opts.onEndTurnWithoutTool?.() ?? null;
      if (nudge === null) return finish("end_turn");
      messages.push({ role: "user", content: nudge });
    }
    return finish("max_iterations");
  } catch (err) {
    // A signal-triggered failure is a cancellation, not an error — whether it
    // surfaced as APIUserAbortError mid-stream or any other abort artifact.
    if (opts.signal?.aborted) return finish("aborted");
    return finish(
      "error",
      null,
      err instanceof Error ? err.message : String(err),
    );
  }
}
