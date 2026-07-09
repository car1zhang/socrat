"use client";

import type {
  ActivityEvent,
  ArchitectConfig,
  CourseDetail,
  JobStats,
  PublicNode,
} from "@socrat/shared";
import {
  DEFAULT_ARCHITECT_CONFIG,
  isTerminal,
  MAX_ACTIVITY_EVENTS,
} from "@socrat/shared";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useRouter } from "next/navigation";
import {
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentConfigPicker } from "../../../components/AgentConfigPicker";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { Frame } from "../../../components/Frame";
import { useToast } from "../../../components/Toaster";
import { api, formatUsd } from "../../../lib/api";
import { courseCostBreakdown } from "../../../lib/cost";
import { layoutDag, type LaidNode } from "../../../lib/dagLayout";
import { useSseEvent, useSseStatus } from "../../../lib/useSse";

const STATUS_TEXT: Record<PublicNode["status"], string> = {
  unvisited: "unvisited",
  in_progress: "in progress",
  solved: "solved",
  revealed: "revealed",
};

function nodeColors(n: PublicNode): {
  fill: string;
  stroke: string;
  labFill: string;
  dashed: boolean;
  width: number;
} {
  if (n.kind === "consolidation") {
    return {
      fill: "var(--counter-soft)",
      stroke: "var(--counter)",
      labFill: "var(--counter)",
      dashed: false,
      width: 1.6,
    };
  }
  switch (n.status) {
    case "solved":
      return { fill: "var(--solved-soft)", stroke: "var(--solved)", labFill: "var(--solved)", dashed: false, width: 1.4 };
    case "revealed":
      return { fill: "var(--revealed-soft)", stroke: "var(--revealed)", labFill: "var(--revealed)", dashed: true, width: 1.4 };
    case "in_progress":
      return { fill: "var(--accent-soft)", stroke: "var(--accent)", labFill: "var(--accent)", dashed: false, width: 2 };
    default:
      return { fill: "var(--surface)", stroke: "var(--hairline-2)", labFill: "var(--text-2)", dashed: false, width: 1.4 };
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export default function CoursePage({
  params,
}: {
  params: Promise<{ courseId: string }>;
}) {
  const { courseId } = use(params);
  const { toast } = useToast();
  const { epoch } = useSseStatus();
  const router = useRouter();
  const [detail, setDetail] = useState<CourseDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feed, setFeed] = useState<ActivityEvent[]>([]);
  const [stats, setStats] = useState<JobStats | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  // Architect override picked on this page; null = show the course's stored
  // config (or the default) until the user touches the chips.
  const [retryCfg, setRetryCfg] = useState<ArchitectConfig | null>(null);
  const loadSeq = useRef(0);

  useEffect(() => {
    // navigating to another course reuses this component — reset its state
    loadSeq.current++;
    setDetail(null);
    setError(null);
    setFeed([]);
    setStats(null);
    setRetryCfg(null);
  }, [courseId]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const res = await api.getCourse(courseId);
    if (seq !== loadSeq.current) return; // superseded by a newer load
    if (res.ok) {
      setDetail(res.data);
      setError(null);
      // reload/late-join: seed the run view from the server-side snapshot.
      // Merge rather than replace — a live event can land between the server
      // serializing the ring buffer and this state write, and stats only ever
      // advance (guard against a stale snapshot regressing a newer iteration).
      if (res.data.activeJob) {
        const { activity, ...snapshotStats } = res.data.activeJob;
        setFeed((prev) => {
          const ids = new Set(activity.map((e) => e.id));
          const extra = prev.filter((e) => !ids.has(e.id));
          return [...activity, ...extra].slice(-MAX_ACTIVITY_EVENTS);
        });
        setStats((prev) =>
          prev && prev.iteration > snapshotStats.iteration ? prev : snapshotStats,
        );
      }
    } else {
      setError(res.error);
    }
  }, [courseId]);

  useEffect(() => {
    void load();
  }, [load, epoch]);

  useSseEvent((ev) => {
    if (!("courseId" in ev) || ev.courseId !== courseId) return;
    if (ev.type === "job.progress") {
      if (ev.stats) setStats(ev.stats);
      const event = ev.event;
      if (event) {
        // snapshot + live events can overlap around a reload — dedupe by id
        setFeed((prev) =>
          prev.some((e) => e.id === event.id)
            ? prev
            : [...prev, event].slice(-MAX_ACTIVITY_EVENTS),
        );
      }
    } else {
      void load();
    }
  });

  const architectCfg =
    retryCfg ?? detail?.course.architectConfig ?? DEFAULT_ARCHITECT_CONFIG;

  async function retry() {
    // Only pass a config the user actually picked — otherwise keep stored.
    const res = await api.retryCourse(courseId, retryCfg ?? undefined);
    if (res.ok) {
      setFeed([]);
      setStats(null);
      toast({ title: "Retry queued", tag: "BUILD" });
      void load();
    } else {
      toast({ title: `Retry failed — ${res.error}`, tag: "ERR" });
    }
  }

  async function doCancel() {
    const res = await api.cancelCourse(courseId);
    // 409 = the job already finished in the click→cancel gap; not an error,
    // the refetch shows the true (done) state.
    if (!res.ok && res.status !== 409) {
      toast({ title: `Cancel failed — ${res.error}`, tag: "ERR" });
    }
    void load();
  }

  async function doDelete() {
    const res = await api.deleteCourse(courseId);
    if (res.ok) {
      toast({ title: `Deleted — ${detail?.course.topic ?? courseId}`, tag: "DEL" });
      router.push("/");
    } else {
      toast({ title: `Delete failed — ${res.error}`, tag: "ERR" });
    }
  }

  const course = detail?.course;
  const retryControls = (
    <div className="retry-row">
      <button className="mini" onClick={() => void retry()}>
        Retry
      </button>
      <AgentConfigPicker
        label="architect"
        config={architectCfg}
        defaultEffort={DEFAULT_ARCHITECT_CONFIG.effort ?? "max"}
        onChange={setRetryCfg}
      />
    </div>
  );
  const doneCount =
    detail?.nodes.filter((n) => n.kind === "concept" && isTerminal(n.status))
      .length ?? 0;
  const conceptCount =
    detail?.nodes.filter((n) => n.kind === "concept").length ?? 0;

  // destructive actions live bottom-right — beside the legend on ready
  // courses, on their own row for every other status
  const pageActions = course && (
    <div className="page-actions">
      {course.status === "generating" && (
        <button
          className="mini tiny hot"
          onClick={() => setCancelOpen(true)}
          aria-label={`Cancel generation of ${course.topic}`}
        >
          cancel
        </button>
      )}
      <button
        className="mini tiny hot"
        onClick={() => setDeleteOpen(true)}
        aria-label={`Delete course ${course.topic}`}
      >
        delete
      </button>
    </div>
  );

  return (
    <Frame
      path={`socrat/courses/${courseId}`}
      back={{ href: "/", label: "courses" }}
      right={
        course && detail ? (
          <>
            {course.topic} · <b>{doneCount}/{conceptCount}</b> ·{" "}
            <CostSummary detail={detail} />
          </>
        ) : undefined
      }
    >
      {!detail && !error && <p className="empty-note">Loading course…</p>}
      {error && (
        <>
          <p className="err-text">{error}</p>
          <button className="mini" onClick={() => void load()}>
            Retry
          </button>
        </>
      )}

      {course?.status === "generating" && (
        <div className="genpanel">
          <div className="gp-head">
            <span className="pill gen">generating</span>
            Architect is building the course…
          </div>
          {stats && <RunStats stats={stats} />}
          {feed.map((event) => (
            <div className={`gp-line k-${event.kind}`} key={event.id}>
              <span>{event.label}</span>
            </div>
          ))}
          <span className="gp-wait">▮</span>
        </div>
      )}

      {course?.status === "rejected" && (
        <>
          <p className="err-text">
            Declined — {course.rejectionReason ?? "not derivable"}
          </p>
          {retryControls}
        </>
      )}

      {course?.status === "failed" && (
        <>
          <p className="err-text">Generation failed.</p>
          {retryControls}
        </>
      )}

      {course?.status === "cancelled" && (
        <>
          <p className="err-text">
            Generation cancelled
            {detail && detail.costUsd > 0
              ? ` — ${formatUsd(detail.costUsd)} spent so far is kept in the ledger`
              : ""}
            .
          </p>
          {retryControls}
        </>
      )}

      {detail && course?.status === "ready" && (
        <>
          <DagViewer detail={detail} courseId={courseId} />
          <div className="foot-row">
            <div className="legend">
              <span>
                <b style={{ background: "var(--solved)" }} />solved
              </span>
              <span>
                <b style={{ background: "var(--revealed)" }} />revealed
              </span>
              <span>
                <b style={{ background: "var(--accent)" }} />in progress
              </span>
              <span>
                <b style={{ background: "var(--hairline-2)" }} />unvisited
              </span>
              <span>
                <b style={{ background: "var(--counter)" }} />consolidation
              </span>
              <span>↩ inserted by decomposition</span>
            </div>
            {pageActions}
          </div>
        </>
      )}

      {course?.status !== "ready" && pageActions}

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this course?"
        description={`Delete "${course?.topic ?? courseId}"? All nodes, chats, and history — permanent.${course?.status === "generating" ? " The running generation will be cancelled first." : ""}`}
        confirmLabel="Delete course"
        danger
        onConfirm={() => void doDelete()}
      />

      <ConfirmDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Cancel this generation?"
        description={`Stop the Architect mid-run?${stats && stats.usageSoFar.costUsd > 0 ? ` The ${formatUsd(stats.usageSoFar.costUsd)} spent so far is kept in the cost ledger.` : ""} You can retry afterwards.`}
        confirmLabel="Cancel generation"
        danger
        onConfirm={() => void doCancel()}
      />
    </Frame>
  );
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

function RunStats({ stats }: { stats: JobStats }) {
  // ticking elapsed clock — re-render every second while mounted
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const elapsed = formatElapsed(now - Date.parse(stats.startedAt));
  return (
    <div className="gp-stats">
      <span>{elapsed}</span>
      <span>
        iter {stats.iteration}/{stats.maxIterations}
      </span>
      <span>
        {stats.nodesCreated} node{stats.nodesCreated === 1 ? "" : "s"}
      </span>
      <span>{formatUsd(stats.usageSoFar.costUsd)}</span>
    </div>
  );
}

function CostSummary({ detail }: { detail: CourseDetail }) {
  const b = courseCostBreakdown(detail);
  if (!b) return <>{formatUsd(detail.costUsd)}</>;
  const parts = [
    {
      label: "gen",
      long: "generation — initial Architect run (incl. retries)",
      usd: b.generationUsd,
    },
    { label: "judge", long: "judge — all chat-turn spend", usd: b.judgeUsd },
    {
      label: "decomp",
      long: "decomposition — Architect decompose jobs",
      usd: b.decompositionUsd,
    },
  ].filter((p) => p.usd > 0);
  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <span>
            {formatUsd(b.totalUsd)}
            {parts.map((p) => (
              <span key={p.label}>
                {" · "}
                {p.label} {formatUsd(p.usd)}
              </span>
            ))}
          </span>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className="tip" sideOffset={6}>
            {parts.length > 0
              ? parts.map((p) => (
                  <div key={p.label}>
                    {p.long}: {formatUsd(p.usd)}
                  </div>
                ))
              : `total spend: ${formatUsd(b.totalUsd)}`}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function DagViewer({
  detail,
  courseId,
}: {
  detail: CourseDetail;
  courseId: string;
}) {
  const router = useRouter();
  const layout = useMemo(
    () => layoutDag(detail.nodes, detail.course.edges),
    [detail],
  );
  // entrance cascade order = layout order (row by row, top-down); capped so
  // the full stagger stays under ~400ms. Edges reuse their target node's
  // index so each edge draws in as its endpoint lands.
  const cascadeIndex = useMemo(
    () =>
      new Map(layout.nodes.map((ln, i) => [ln.node.id, Math.min(i, 13)])),
    [layout],
  );
  const perNodeCost = courseCostBreakdown(detail)?.perNode;

  const wrapRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const drag = useRef<{ px: number; py: number; moved: number } | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  const didFit = useRef(false);
  const userMoved = useRef(false);

  const fit = useCallback(() => {
    const el = wrapRef.current;
    if (!el || layout.width === 0) return;
    const { width: cw, height: ch } = el.getBoundingClientRect();
    const k = Math.min(1, cw / layout.width, ch / layout.height);
    userMoved.current = false;
    setView({
      x: (cw - layout.width * k) / 2,
      y: (ch - layout.height * k) / 2,
      k,
    });
  }, [layout]);

  // fit once on first layout — SSE-driven refetches must not reset the
  // user's pan/zoom
  useEffect(() => {
    if (!didFit.current && layout.width > 0) {
      didFit.current = true;
      fit();
    }
  }, [fit, layout]);

  // re-fit on container resize, but only while the user hasn't taken over
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!userMoved.current) fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  // wheel zoom must be a non-passive listener to preventDefault page scroll
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      userMoved.current = true;
      const v = viewRef.current;
      const k = Math.min(3, Math.max(0.2, v.k * Math.exp(-e.deltaY * 0.0016)));
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      setView({
        k,
        x: cx - ((cx - v.x) * k) / v.k,
        y: cy - ((cy - v.y) * k) / v.k,
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const zoomBy = (factor: number) => {
    const el = wrapRef.current;
    if (!el) return;
    const v = viewRef.current;
    const k = Math.min(3, Math.max(0.2, v.k * factor));
    const rect = el.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    setView({
      k,
      x: cx - ((cx - v.x) * k) / v.k,
      y: cy - ((cy - v.y) * k) / v.k,
    });
  };

  const openNode = (n: LaidNode) => {
    if ((drag.current?.moved ?? 0) > 5) return;
    router.push(`/courses/${courseId}/nodes/${n.node.id}`);
  };

  return (
    <div
      ref={wrapRef}
      className={grabbing ? "graph-wrap grabbing" : "graph-wrap"}
    >
      <svg
        onPointerDown={(e) => {
          (e.target as Element).setPointerCapture?.(e.pointerId);
          drag.current = { px: e.clientX, py: e.clientY, moved: 0 };
          setGrabbing(true);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || !grabbing) return;
          const dx = e.clientX - d.px;
          const dy = e.clientY - d.py;
          d.px = e.clientX;
          d.py = e.clientY;
          d.moved += Math.abs(dx) + Math.abs(dy);
          userMoved.current = true;
          setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
        }}
        onPointerUp={() => setGrabbing(false)}
        onPointerLeave={() => setGrabbing(false)}
      >
        <defs>
          <marker
            id="arr"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto"
          >
            <path d="M0 0 L8 4 L0 8 z" fill="var(--hairline-2)" />
          </marker>
        </defs>
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          <g
            stroke="var(--hairline-2)"
            strokeWidth={1.4}
            fill="none"
            markerEnd="url(#arr)"
          >
            {layout.edges.map((e) => (
              <path
                key={`${e.fromId}-${e.toId}`}
                className="dag-edge"
                d={e.path}
                // normalizes the stroke-dash draw-on math to 0..1
                pathLength={1}
                style={
                  { "--i": cascadeIndex.get(e.toId) ?? 0 } as React.CSSProperties
                }
              />
            ))}
          </g>
          {layout.nodes.map((ln) => {
            const n = ln.node;
            const c = nodeColors(n);
            const isCapsule = n.kind === "consolidation";
            const order = n.recommendedOrder != null ? `#${n.recommendedOrder}` : "#·";
            const lab = isCapsule
              ? "finale"
              : `${order} ${STATUS_TEXT[n.status]}${n.insertedBy ? " · inserted ↩" : ""}`;
            const cost = perNodeCost?.[n.id];
            const costTip = cost
              ? ` · judge ${formatUsd(cost.judgeUsd)}${cost.architectUsd > 0 ? ` · architect ${formatUsd(cost.architectUsd)}` : ""}`
              : "";
            return (
              <g
                key={n.id}
                className="dag-node"
                style={
                  { "--i": cascadeIndex.get(n.id) ?? 0 } as React.CSSProperties
                }
                onClick={() => openNode(ln)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    router.push(`/courses/${courseId}/nodes/${n.id}`);
                  }
                }}
                tabIndex={0}
                role="link"
                aria-label={n.name}
              >
                <title>{`${n.name} — ${isCapsule ? "consolidation" : STATUS_TEXT[n.status]}${costTip}`}</title>
                <rect
                  x={ln.x}
                  y={ln.y}
                  width={ln.w}
                  height={ln.h}
                  rx={isCapsule ? 28 : 6}
                  fill={c.fill}
                  stroke={c.stroke}
                  strokeWidth={c.width}
                  strokeDasharray={c.dashed ? "4 3" : undefined}
                />
                <text
                  className="lab"
                  x={ln.x + (isCapsule ? 20 : 14)}
                  y={ln.y + 22}
                  fontSize={isCapsule ? 9 : 9.5}
                  fill={c.labFill}
                >
                  {lab}
                </text>
                <text
                  className="name"
                  x={ln.x + (isCapsule ? 18 : 14)}
                  y={ln.y + 40}
                  fontSize={isCapsule ? 11.5 : 12.5}
                  fill="var(--text)"
                >
                  {truncate(n.name, isCapsule ? 13 : 21)}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
      <div className="zoom-hud">
        <button aria-label="Zoom out" onClick={() => zoomBy(1 / 1.25)}>
          −
        </button>
        <span className="pct">{Math.round(view.k * 100)}%</span>
        <button aria-label="Zoom in" onClick={() => zoomBy(1.25)}>
          +
        </button>
        <button aria-label="Reset view" onClick={fit}>
          ⟳
        </button>
      </div>
    </div>
  );
}
