import type {
  CourseCostBreakdown,
  CourseNode,
  NodeCost,
} from "@socrat/shared";
import {
  architectUsdPerNode,
  jobUsdByType,
  judgeUsdPerNode,
} from "./courseStore.js";

/**
 * Cost DTO shaping over the store's SQL aggregates: job spend (architect
 * runs — generation and decomposition) and chat-turn spend (judge).
 * Summarizer (haiku) calls are not usage-tracked and are excluded; they cost
 * fractions of a cent per node.
 */

export async function computeNodeCost(
  courseId: string,
  nodeId: string,
): Promise<NodeCost> {
  const [judge, architect] = await Promise.all([
    judgeUsdPerNode(courseId),
    architectUsdPerNode(courseId),
  ]);
  return {
    judgeUsd: judge[nodeId] ?? 0,
    architectUsd: architect[nodeId] ?? 0,
  };
}

export async function computeCourseCostBreakdown(
  courseId: string,
  nodes: CourseNode[],
): Promise<CourseCostBreakdown> {
  const [judge, architect, { generationUsd, decompositionUsd }] =
    await Promise.all([
      judgeUsdPerNode(courseId),
      architectUsdPerNode(courseId),
      jobUsdByType(courseId),
    ]);
  const perNode: Record<string, NodeCost> = {};
  let judgeUsd = 0;
  for (const node of nodes) {
    const cost: NodeCost = {
      judgeUsd: judge[node.id] ?? 0,
      architectUsd: architect[node.id] ?? 0,
    };
    perNode[node.id] = cost;
    judgeUsd += cost.judgeUsd;
  }
  return {
    generationUsd,
    decompositionUsd,
    judgeUsd,
    totalUsd: generationUsd + decompositionUsd + judgeUsd,
    perNode,
  };
}
