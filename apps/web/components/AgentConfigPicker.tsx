"use client";

import type { AgentModel, Effort } from "@socrat/shared";
import { EffortSchema, NO_EFFORT_MODELS } from "@socrat/shared";
import { EFFORT_OPTIONS, MODEL_OPTIONS } from "../lib/models";
import { TokenSelect } from "./TokenSelect";

interface AgentConfig {
  model: AgentModel;
  effort: Effort | null;
}

/**
 * Paired model + effort chips (judge on the node page, architect on the
 * start form and retry panels). Models that reject effort disable the chip:
 * switching to one nulls effort, switching away restores `defaultEffort`.
 */
export function AgentConfigPicker({
  label,
  config,
  defaultEffort,
  onChange,
}: {
  label: string;
  config: AgentConfig;
  defaultEffort: Effort;
  onChange: (c: AgentConfig) => void;
}) {
  const noEffort = NO_EFFORT_MODELS.includes(config.model);
  return (
    <div className="agent-cfg">
      <TokenSelect
        label={label}
        value={config.model}
        options={MODEL_OPTIONS}
        onValueChange={(v) => {
          const model = v as AgentModel;
          onChange({
            model,
            effort: NO_EFFORT_MODELS.includes(model)
              ? null
              : (config.effort ?? defaultEffort),
          });
        }}
      />
      <TokenSelect
        label="effort"
        value={noEffort ? "" : (config.effort ?? "")}
        options={EFFORT_OPTIONS}
        disabled={noEffort}
        onValueChange={(v) => {
          const parsed = EffortSchema.safeParse(v);
          if (parsed.success) {
            onChange({ model: config.model, effort: parsed.data });
          }
        }}
      />
    </div>
  );
}
