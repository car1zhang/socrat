import type { AgentModel } from "@socrat/shared";
import { AgentModelSchema, EffortSchema } from "@socrat/shared";

/** Display names + TokenSelect options for the agent model/effort pickers
 * (judge on the node page, architect on the start form and retry panels). */

export const MODEL_LABELS: Record<AgentModel, string> = {
  "claude-sonnet-5": "sonnet",
  "claude-fable-5": "fable",
  "claude-opus-4-8": "opus",
  "claude-haiku-4-5": "haiku",
};

export const MODEL_OPTIONS = AgentModelSchema.options.map((m) => ({
  value: m,
  label: MODEL_LABELS[m],
}));

export const EFFORT_OPTIONS = EffortSchema.options.map((e) => ({
  value: e,
  label: e,
}));

export function shortModel(model: string | null): string {
  if (!model) return "";
  return MODEL_LABELS[model as AgentModel] ?? model;
}
