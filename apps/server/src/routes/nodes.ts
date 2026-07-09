import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  DEFAULT_JUDGE_CONFIG,
  isTerminal,
  JudgeConfigSchema,
  NO_EFFORT_MODELS,
  toPublicNode,
  type ChatTurn,
  type CourseNode,
  type JudgeTurnResponse,
  type NodeDetail,
} from "@socrat/shared";
import { runJudgeTurn, summarizeNode } from "../agents/index.js";
import type { JudgeTurnOutput } from "../agents/types.js";
import { activePath, appendTurn, revertTo } from "../chatTree.js";
import { computeNodeCost } from "../costs.js";
import {
  readChat,
  readNode,
  updateChat,
  updateNode,
  updateNodeAndChat,
} from "../courseStore.js";
import {
  enqueueDecomposeNode,
  errorMessage,
  hasPendingDecompose,
  runClimbBackUpCheck,
} from "../jobs.js";
import { openEventStream } from "../sse.js";

type NodeParams = { courseId: string; nodeId: string };

const MessageBodySchema = z.object({
  content: z.string().refine((s) => s.trim() !== "", "content must be non-empty"),
});
const DecomposeBodySchema = z.object({ reason: z.string().optional() });
const RevertBodySchema = z.object({ turnId: z.string() });

/** One in-flight judge turn per node (spec: 409 on overlap). */
const turnsInFlight = new Set<string>();

async function decompositionPendingFor(
  courseId: string,
  node: CourseNode,
): Promise<boolean> {
  return (
    node.decompositionState === "pending" ||
    (await hasPendingDecompose(courseId, node.id))
  );
}

export function registerNodeRoutes(app: FastifyInstance): void {
  app.get<{ Params: NodeParams }>(
    "/api/courses/:courseId/nodes/:nodeId",
    async (request, reply) => {
      const { courseId, nodeId } = request.params;
      const node = await readNode(courseId, nodeId);
      if (!node) {
        return reply.status(404).send({ ok: false, error: "node not found" });
      }
      const chat = await readChat(courseId, nodeId);
      const data: NodeDetail = {
        node: toPublicNode(node),
        chat,
        decompositionPending: await decompositionPendingFor(courseId, node),
        cost: await computeNodeCost(courseId, nodeId),
      };
      return { ok: true, data };
    },
  );

  app.post<{ Params: NodeParams }>(
    "/api/courses/:courseId/nodes/:nodeId/messages",
    async (request, reply) => {
      const { courseId, nodeId } = request.params;
      const parsed = MessageBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ ok: false, error: z.prettifyError(parsed.error) });
      }
      const content = parsed.data.content;

      const inFlightKey = `${courseId}/${nodeId}`;
      if (turnsInFlight.has(inFlightKey)) {
        return reply.status(409).send({ ok: false, error: "turn in flight" });
      }
      turnsInFlight.add(inFlightKey);
      try {
        const node = await readNode(courseId, nodeId);
        if (!node) {
          return reply.status(404).send({ ok: false, error: "node not found" });
        }
        if (node.kind === "consolidation") {
          return reply.status(400).send({
            ok: false,
            error: "consolidation nodes have no judge chat",
          });
        }

        const chat = await readChat(courseId, nodeId);
        const judgeConfig = node.judgeConfig ?? DEFAULT_JUDGE_CONFIG;
        const history = activePath(chat);

        // All pre-flight checks passed — commit to streaming from here on.
        // Every outcome below is an SSE frame on a 200 response.
        openEventStream(reply);
        const send = (frame: unknown) => {
          if (reply.raw.destroyed || reply.raw.writableEnded) return;
          reply.raw.write(`data: ${JSON.stringify(frame)}\n\n`);
        };

        let output: JudgeTurnOutput;
        try {
          output = await runJudgeTurn({
            courseId,
            nodeId,
            userContent: content,
            history,
            judgeConfig,
            onDelta: (text) => send({ type: "delta", text }),
          });
        } catch (err) {
          // Nothing committed — the client shows a retryable error bubble.
          request.log.error(err, "judge turn failed");
          send({ type: "error", error: errorMessage(err) });
          reply.raw.end();
          return;
        }

        try {
          // Commit the turn pair, activeId move, and node status transition
          // in ONE store transaction.
          let userTurn: ChatTurn | undefined;
          let judgeTurn: ChatTurn | undefined;
          const { node: updatedNode } = await updateNodeAndChat(
            courseId,
            nodeId,
            (n) => {
              if (output.verdict === "correct") return { ...n, status: "solved" };
              if (n.status === "unvisited") return { ...n, status: "in_progress" };
              return n;
            },
            (current) => {
              const withUser = appendTurn(current, current.activeId, {
                role: "user",
                content,
                verdict: null,
                diagrams: [],
                citations: [],
                usage: null,
                model: null,
              });
              userTurn = withUser.turn;
              const withJudge = appendTurn(withUser.tree, withUser.turn.id, {
                role: "judge",
                content: output.message,
                verdict: output.verdict,
                diagrams: output.diagrams,
                citations: output.citations,
                usage: output.usage,
                model: output.model,
              });
              judgeTurn = withJudge.turn;
              return withJudge.tree;
            },
          );

          if (output.verdict === "correct") {
            void summarizeNode(courseId, nodeId).catch((err) =>
              request.log.error(err, "summarizeNode failed"),
            );
            void runClimbBackUpCheck(courseId, nodeId).catch((err) =>
              request.log.error(err, "climb-back-up check failed"),
            );
          } else if (
            output.verdict === "decompose" &&
            !(await hasPendingDecompose(courseId, nodeId))
          ) {
            await enqueueDecomposeNode(
              courseId,
              nodeId,
              output.decompositionReason ?? "missing prerequisite",
            );
          }

          const data: JudgeTurnResponse = {
            turns: [userTurn!, judgeTurn!],
            node: toPublicNode(updatedNode),
            activeId: judgeTurn!.id,
          };
          send({ type: "done", data });
        } catch (err) {
          // Commit failure after a successful judge call — surface it on the
          // stream rather than dying with a half-open socket.
          request.log.error(err, "judge turn commit failed");
          send({ type: "error", error: errorMessage(err) });
        }
        reply.raw.end();
        return;
      } finally {
        turnsInFlight.delete(inFlightKey);
      }
    },
  );

  app.post<{ Params: NodeParams }>(
    "/api/courses/:courseId/nodes/:nodeId/skip",
    async (request, reply) => {
      const { courseId, nodeId } = request.params;
      const node = await readNode(courseId, nodeId);
      if (!node) {
        return reply.status(404).send({ ok: false, error: "node not found" });
      }
      if (node.kind === "consolidation") {
        return reply.status(400).send({
          ok: false,
          error: "consolidation nodes cannot be skipped",
        });
      }
      if (isTerminal(node.status)) {
        return { ok: true, data: toPublicNode(node) };
      }
      const updated = await updateNode(courseId, nodeId, (n) =>
        isTerminal(n.status) ? n : { ...n, status: "revealed" },
      );
      void summarizeNode(courseId, nodeId).catch((err) =>
        request.log.error(err, "summarizeNode failed"),
      );
      void runClimbBackUpCheck(courseId, nodeId).catch((err) =>
        request.log.error(err, "climb-back-up check failed"),
      );
      return { ok: true, data: toPublicNode(updated) };
    },
  );

  app.post<{ Params: NodeParams }>(
    "/api/courses/:courseId/nodes/:nodeId/decompose",
    async (request, reply) => {
      const { courseId, nodeId } = request.params;
      const parsed = DecomposeBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ ok: false, error: z.prettifyError(parsed.error) });
      }
      const node = await readNode(courseId, nodeId);
      if (!node) {
        return reply.status(404).send({ ok: false, error: "node not found" });
      }
      if (node.kind === "consolidation") {
        return reply.status(400).send({
          ok: false,
          error: "consolidation nodes cannot be decomposed",
        });
      }
      if (await hasPendingDecompose(courseId, nodeId)) {
        return reply.status(409).send({
          ok: false,
          error: "a decomposition for this node is already pending",
        });
      }
      const reason = parsed.data.reason?.trim();
      const job = await enqueueDecomposeNode(
        courseId,
        nodeId,
        reason && reason !== "" ? reason : "user requested decomposition",
      );
      return reply.status(202).send({ ok: true, data: { jobId: job.id } });
    },
  );

  app.post<{ Params: NodeParams }>(
    "/api/courses/:courseId/nodes/:nodeId/revert",
    async (request, reply) => {
      const { courseId, nodeId } = request.params;
      const parsed = RevertBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ ok: false, error: z.prettifyError(parsed.error) });
      }
      const node = await readNode(courseId, nodeId);
      if (!node) {
        return reply.status(404).send({ ok: false, error: "node not found" });
      }
      let chat;
      try {
        chat = await updateChat(courseId, nodeId, (c) =>
          revertTo(c, parsed.data.turnId),
        );
      } catch (err) {
        return reply.status(404).send({ ok: false, error: errorMessage(err) });
      }
      const data: NodeDetail = {
        node: toPublicNode(node),
        chat,
        decompositionPending: await decompositionPendingFor(courseId, node),
        cost: await computeNodeCost(courseId, nodeId),
      };
      return { ok: true, data };
    },
  );

  app.put<{ Params: NodeParams }>(
    "/api/courses/:courseId/nodes/:nodeId/judge-config",
    async (request, reply) => {
      const { courseId, nodeId } = request.params;
      const parsed = JudgeConfigSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ ok: false, error: z.prettifyError(parsed.error) });
      }
      const node = await readNode(courseId, nodeId);
      if (!node) {
        return reply.status(404).send({ ok: false, error: "node not found" });
      }
      // Haiku rejects output_config.effort — normalize rather than 400.
      const judgeConfig = NO_EFFORT_MODELS.includes(parsed.data.model)
        ? { ...parsed.data, effort: null }
        : parsed.data;
      const updated = await updateNode(courseId, nodeId, (n) => ({
        ...n,
        judgeConfig,
      }));
      return { ok: true, data: toPublicNode(updated) };
    },
  );
}
