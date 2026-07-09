"use client";

import { useMemo } from "react";
import { sanitizeSvg } from "../lib/sanitizeSvg";

/** Sanitized inline-SVG renderer (safe for model-generated markup). */
export function SafeSvg({ svg }: { svg: string }) {
  const clean = useMemo(() => sanitizeSvg(svg), [svg]);
  if (!clean) return null;
  return (
    <div className="svg-holder" dangerouslySetInnerHTML={{ __html: clean }} />
  );
}

/** Diagram card with the mockup's "fig —" caption treatment. */
export function DiagramCard({
  svg,
  caption,
}: {
  svg: string;
  caption?: string | null;
}) {
  return (
    <div className="diagram-ph">
      <SafeSvg svg={svg} />
      {caption && <div className="cap">{caption}</div>}
    </div>
  );
}
