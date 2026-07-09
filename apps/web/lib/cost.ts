import type { CourseDetail, NodeDetail } from "@socrat/shared";

/**
 * Cost-breakdown fields landing in @socrat/shared (CourseDetail.costBreakdown,
 * NodeDetail.cost). Typed structurally and feature-detected here so the UI
 * renders nothing (instead of crashing) against a server that doesn't send
 * them yet; the accessors keep working unchanged once the schema lands.
 */

export interface NodeCost {
  judgeUsd: number;
  architectUsd: number;
}

export interface CostBreakdown {
  generationUsd: number;
  decompositionUsd: number;
  judgeUsd: number;
  totalUsd: number;
  perNode: Record<string, NodeCost>;
}

export function courseCostBreakdown(
  detail: CourseDetail,
): CostBreakdown | undefined {
  const b = (detail as CourseDetail & { costBreakdown?: CostBreakdown })
    .costBreakdown;
  if (!b || typeof b.totalUsd !== "number") return undefined;
  return b;
}

export function nodeCost(detail: NodeDetail): NodeCost | undefined {
  const c = (detail as NodeDetail & { cost?: NodeCost }).cost;
  if (!c || typeof c.judgeUsd !== "number") return undefined;
  return c;
}
