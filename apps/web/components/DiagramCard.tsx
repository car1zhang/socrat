"use client";

import { useMemo, useRef } from "react";
import { sanitizeSvg } from "../lib/sanitizeSvg";
import { useSvgAnimation } from "../lib/useSvgAnimation";

/** Sanitized inline-SVG renderer (safe for model-generated markup). */
export function SafeSvg({ svg }: { svg: string }) {
  // The dangerouslySetInnerHTML OBJECT must keep a stable identity: React 19
  // re-sets innerHTML whenever the prop object changes identity (even with an
  // equal __html string), which replaces the <svg> and resets any running
  // SMIL/CSS animation on unrelated re-renders (e.g. the playback controls).
  const html = useMemo(() => {
    const clean = sanitizeSvg(svg);
    return clean ? { __html: clean } : null;
  }, [svg]);
  if (!html) return null;
  return <div className="svg-holder" dangerouslySetInnerHTML={html} />;
}

const SPEED_LABEL: Record<number, string> = { 0.5: "0.5×", 1: "1×", 2: "2×" };

/** Diagram card with the mockup's "fig —" caption treatment. */
export function DiagramCard({
  svg,
  caption,
}: {
  svg: string;
  caption?: string | null;
}) {
  const holderRef = useRef<HTMLDivElement>(null);
  const { animated, playing, speed, togglePlay, cycleSpeed, restart } =
    useSvgAnimation(holderRef, svg);

  return (
    <div className="diagram-ph">
      <div ref={holderRef}>
        <SafeSvg svg={svg} />
      </div>
      {animated && (
        <div className="diagram-controls">
          <button
            type="button"
            onClick={togglePlay}
            aria-label={playing ? "Pause animation" : "Play animation"}
          >
            {playing ? "⏸" : "▶"}
          </button>
          <button
            type="button"
            onClick={cycleSpeed}
            aria-label={`Playback speed ${SPEED_LABEL[speed]} — click to change`}
          >
            {SPEED_LABEL[speed]}
          </button>
          <button type="button" onClick={restart} aria-label="Restart animation">
            ↺
          </button>
        </div>
      )}
      {caption && <div className="cap">{caption}</div>}
    </div>
  );
}
