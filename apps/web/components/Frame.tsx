"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useSseStatus } from "../lib/useSse";

/**
 * The mockup's app frame: chrome bar (path + live LED), app nav with the
 * socrat wordmark, then the screen content.
 */
export function Frame({
  path,
  right,
  busy,
  back,
  children,
}: {
  path: string;
  right?: ReactNode;
  /** Pulses the status LED (e.g. while a judge turn is in flight). */
  busy?: boolean;
  /** Back affordance rendered left of the wordmark, e.g. "← graph". */
  back?: { href: string; label: string };
  children: ReactNode;
}) {
  const { connected } = useSseStatus();
  const ledClass = busy ? "led busy" : connected ? "led" : "led off";
  const ledText = busy ? "judge running" : connected ? "sse live" : "sse reconnecting";
  return (
    <div className="frame">
      <div className="chrome">
        <span>{path}</span>
        <span className={ledClass}>{ledText}</span>
      </div>
      <div className="pane">
        <div className="app-nav">
          <span className="nav-left">
            {back && (
              <Link href={back.href} className="backlink">
                ← {back.label}
              </Link>
            )}
            <Link href="/" className="mark">
              socra<i>t</i>
            </Link>
          </span>
          {right && <span className="right">{right}</span>}
        </div>
        {children}
      </div>
    </div>
  );
}
