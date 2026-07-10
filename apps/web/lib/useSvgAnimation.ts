"use client";

import { useEffect, useRef, useState, type RefObject } from "react";

// Exact casing matters: getElementsByTagName matches SVG (non-HTML) elements
// case-sensitively, and SMIL elements are camelCase in the SVG namespace.
const SMIL_TAGS = new Set(["animate", "animateTransform", "animateMotion", "set"]);

export type PlaybackSpeed = 0.5 | 1 | 2;

const SPEED_CYCLE: readonly PlaybackSpeed[] = [0.5, 1, 2] as const;

interface SvgAnimationApi {
  /** True once we've detected SMIL or CSS animation inside the container's svg. */
  animated: boolean;
  playing: boolean;
  speed: PlaybackSpeed;
  togglePlay: () => void;
  cycleSpeed: () => void;
  restart: () => void;
}

/** True if any element in the SVG uses a SMIL animation element. */
function hasSmilAnimation(svg: SVGSVGElement): boolean {
  for (const tag of SMIL_TAGS) {
    if (svg.getElementsByTagName(tag).length > 0) return true;
  }
  return false;
}

/** True if any <style> in the SVG defines @keyframes or an animation declaration. */
function hasCssAnimation(svg: SVGSVGElement): boolean {
  const styles = svg.getElementsByTagName("style");
  for (const style of Array.from(styles)) {
    const text = style.textContent ?? "";
    if (/@keyframes/i.test(text)) return true;
    if (/animation(-name)?\s*:/i.test(text)) return true;
  }
  return false;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Detects SMIL/CSS animation inside a container's injected <svg> (see
 * SafeSvg) and exposes play/pause/speed/restart controls that drive both
 * animation systems. Safe to call during SSR and against svg elements
 * missing the relevant DOM methods (feature-detected, never throws).
 */
export function useSvgAnimation(
  containerRef: RefObject<HTMLElement | null>,
  svg: string,
): SvgAnimationApi {
  const [animated, setAnimated] = useState(false);
  const [playing, setPlaying] = useState(() => !prefersReducedMotion());
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);

  // SMIL speed-driving state: rAF handle plus the svg-clock time (in
  // seconds) the driver last advanced to.
  const rafRef = useRef<number | null>(null);
  const smilClockRef = useRef<number>(0);
  const lastFrameRef = useRef<number | null>(null);
  // Mirrors `speed` so the rAF closure below always reads the latest value
  // without needing to be re-created every time speed changes mid-drive.
  const speedRef = useRef(speed);
  speedRef.current = speed;

  // Re-detect animation whenever the svg markup changes (new diagram).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      setAnimated(false);
      return;
    }
    const svgEl = container.querySelector("svg");
    if (!svgEl) {
      setAnimated(false);
      return;
    }
    setAnimated(hasSmilAnimation(svgEl) || hasCssAnimation(svgEl));
    // Reset transport state for the new diagram.
    setSpeed(1);
    setPlaying(!prefersReducedMotion());
    smilClockRef.current = 0;
    lastFrameRef.current = null;
  }, [containerRef, svg]);

  function getSvgEl(): SVGSVGElement | null {
    return containerRef.current?.querySelector("svg") ?? null;
  }

  function getCssAnimations(svgEl: SVGSVGElement): Animation[] {
    if (typeof svgEl.getAnimations !== "function") return [];
    try {
      return svgEl.getAnimations({ subtree: true });
    } catch {
      return [];
    }
  }

  function stopSmilDriver() {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    lastFrameRef.current = null;
  }

  /** Drives SMIL playback at a non-1x rate via setCurrentTime, since SMIL
   * has no native playbackRate. Runs while playing && speed !== 1. */
  function startSmilDriver(svgEl: SVGSVGElement) {
    if (typeof svgEl.pauseAnimations !== "function" || typeof svgEl.setCurrentTime !== "function") {
      return;
    }
    stopSmilDriver();
    svgEl.pauseAnimations();
    smilClockRef.current =
      typeof svgEl.getCurrentTime === "function" ? svgEl.getCurrentTime() : 0;
    lastFrameRef.current = null;

    const tick = (now: number) => {
      if (lastFrameRef.current === null) {
        lastFrameRef.current = now;
      }
      const dtMs = now - lastFrameRef.current;
      lastFrameRef.current = now;
      smilClockRef.current += (dtMs / 1000) * speedRef.current;
      try {
        svgEl.setCurrentTime(smilClockRef.current);
      } catch {
        // ignore — some engines throw for out-of-range times
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }

  // Apply playing/speed changes to whichever animation system is present.
  useEffect(() => {
    const svgEl = getSvgEl();
    if (!svgEl || !animated) return;

    // CSS path.
    const cssAnims = getCssAnimations(svgEl);
    for (const anim of cssAnims) {
      try {
        anim.playbackRate = speed;
        if (playing) anim.play();
        else anim.pause();
      } catch {
        // feature not supported — ignore
      }
    }

    // SMIL path.
    const smilOk =
      typeof svgEl.unpauseAnimations === "function" &&
      typeof svgEl.pauseAnimations === "function";
    if (smilOk) {
      if (!playing) {
        stopSmilDriver();
        try {
          svgEl.pauseAnimations();
        } catch {
          // ignore
        }
      } else if (speed === 1) {
        stopSmilDriver();
        try {
          svgEl.unpauseAnimations();
        } catch {
          // ignore
        }
      } else {
        startSmilDriver(svgEl);
      }
    }

    // Always tear the driver down between renders (e.g. before the svg
    // itself is swapped out for a new, possibly non-animated, diagram);
    // the branches above rebuild it from scratch when still applicable.
    return () => stopSmilDriver();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animated, playing, speed]);

  // Clean up any in-flight rAF driver on unmount.
  useEffect(() => stopSmilDriver, []);

  function togglePlay() {
    setPlaying((p) => !p);
  }

  function cycleSpeed() {
    setSpeed((s) => {
      const idx = SPEED_CYCLE.indexOf(s);
      // idx is always found (speed only ever holds a SPEED_CYCLE member), so
      // the modulo index is always in range.
      return SPEED_CYCLE[(idx + 1) % SPEED_CYCLE.length] as PlaybackSpeed;
    });
  }

  function restart() {
    const svgEl = getSvgEl();
    if (!svgEl) return;

    for (const anim of getCssAnimations(svgEl)) {
      try {
        anim.currentTime = 0;
      } catch {
        // ignore
      }
    }

    if (typeof svgEl.setCurrentTime === "function") {
      smilClockRef.current = 0;
      lastFrameRef.current = null;
      try {
        svgEl.setCurrentTime(0);
      } catch {
        // ignore
      }
    }
  }

  return { animated, playing, speed, togglePlay, cycleSpeed, restart };
}
