"use client";

import type { ArchitectConfig, CourseListItem, JobStats } from "@socrat/shared";
import {
  DEFAULT_ARCHITECT_CONFIG,
  REFERENCE_SOFT_CAP_BYTES,
} from "@socrat/shared";
import * as Progress from "@radix-ui/react-progress";
import * as Tooltip from "@radix-ui/react-tooltip";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentConfigPicker } from "../components/AgentConfigPicker";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Frame } from "../components/Frame";
import { useToast } from "../components/Toaster";
import { api, formatBytes, formatUsd } from "../lib/api";
import { useSseEvent, useSseStatus } from "../lib/useSse";

export default function StartPage() {
  const { toast } = useToast();
  const { epoch } = useSseStatus();

  const [topic, setTopic] = useState("");
  // null until the user touches the picker — an untouched form stores null
  // on the course ("use the default"), matching the judge-config convention.
  const [architectCfg, setArchitectCfg] = useState<ArchitectConfig | null>(
    null,
  );
  const [files, setFiles] = useState<File[]>([]);
  const [urls, setUrls] = useState<string[]>([]);
  const [urlInput, setUrlInput] = useState("");
  const [dragging, setDragging] = useState(false);
  const [building, setBuilding] = useState(false);
  const [capDialogOpen, setCapDialogOpen] = useState(false);
  const [courses, setCourses] = useState<CourseListItem[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  // live per-course counters for generating rows, fed by job.progress stats
  const [liveStats, setLiveStats] = useState<Record<string, JobStats>>({});
  const fileInput = useRef<HTMLInputElement>(null);

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const overCap = totalBytes > REFERENCE_SOFT_CAP_BYTES;

  const loadCourses = useCallback(async () => {
    const res = await api.listCourses();
    if (res.ok) {
      setCourses(res.data);
      setListError(null);
      // drop live counters for any course no longer generating
      const generating = new Set(
        res.data.filter((c) => c.status === "generating").map((c) => c.id),
      );
      setLiveStats((prev) => {
        const stale = Object.keys(prev).filter((id) => !generating.has(id));
        if (stale.length === 0) return prev;
        const next = { ...prev };
        for (const id of stale) delete next[id];
        return next;
      });
    } else {
      setListError(res.error);
    }
  }, []);

  useEffect(() => {
    void loadCourses();
  }, [loadCourses, epoch]);

  useSseEvent((ev) => {
    if (ev.type === "job.progress") {
      if (ev.stats) {
        const stats = ev.stats;
        setLiveStats((prev) => ({ ...prev, [ev.courseId]: stats }));
      }
    } else {
      void loadCourses();
    }
  });

  function addFiles(list: FileList | null) {
    if (!list) return;
    setFiles((prev) => [...prev, ...Array.from(list)]);
  }

  function addUrl() {
    const u = urlInput.trim();
    if (!u) return;
    setUrls((prev) => (prev.includes(u) ? prev : [...prev, u]));
    setUrlInput("");
  }

  async function doBuild() {
    setBuilding(true);
    const res = await api.createCourse(
      topic.trim(),
      urls,
      files,
      architectCfg ?? undefined,
    );
    setBuilding(false);
    if (res.ok) {
      toast({ title: `Generating — ${topic.trim()}`, tag: "BUILD" });
      setTopic("");
      setFiles([]);
      setUrls([]);
      void loadCourses();
    } else {
      toast({ title: `Build failed — ${res.error}`, tag: "ERR" });
    }
  }

  function onBuildClick() {
    if (!topic.trim() || building) return;
    if (overCap) {
      setCapDialogOpen(true);
    } else {
      void doBuild();
    }
  }

  async function retry(id: string) {
    const res = await api.retryCourse(id);
    if (res.ok) {
      // drop the previous run's counters so the row doesn't show stale
      // node/cost/elapsed until the new run's first stats event
      setLiveStats((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      toast({ title: "Retry queued", tag: "BUILD" });
      void loadCourses();
    } else {
      toast({ title: `Retry failed — ${res.error}`, tag: "ERR" });
    }
  }

  return (
    <Frame path="socrat" right={<>sess <b>local</b></>}>
      <div className="start-form">
      <h3 className="pane-title">What do you want to derive?</h3>

      <div className="topic-box">
        <span className="prompt">&gt;</span>
        <input
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onBuildClick();
          }}
          placeholder="how does TCP congestion control actually work"
          aria-label="Topic"
        />
      </div>

      <div
        className={dragging ? "dropzone drag" : "dropzone"}
        onClick={() => fileInput.current?.click()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            fileInput.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const items = e.dataTransfer.items;
          if (items && items.length > 0) {
            // skip directories — they arrive as phantom zero-byte files
            const dropped: File[] = [];
            for (const item of Array.from(items)) {
              const entry = (
                item as DataTransferItem & {
                  webkitGetAsEntry?: () => { isDirectory: boolean } | null;
                }
              ).webkitGetAsEntry?.();
              if (entry?.isDirectory) continue;
              const f = item.getAsFile();
              if (f) dropped.push(f);
            }
            setFiles((prev) => [...prev, ...dropped]);
          } else {
            addFiles(e.dataTransfer.files);
          }
        }}
        role="button"
        tabIndex={0}
        aria-label="Add reference files"
      >
        <div className="dz-row">
          <span>Drop reference material — pdf · text · images · urls</span>
          {files.length > 0 && (
            <span className="filechips">
              {files.map((f, i) => (
                <button
                  key={`${f.name}-${i}`}
                  className="filechip"
                  title="Remove"
                  onClick={(e) => {
                    e.stopPropagation();
                    setFiles((prev) => prev.filter((_, j) => j !== i));
                  }}
                >
                  {f.name} <span className="sz">{formatBytes(f.size)}</span>
                  <span className="x">×</span>
                </button>
              ))}
            </span>
          )}
        </div>
        <div className="url-row" onClick={(e) => e.stopPropagation()}>
          <input
            className="url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addUrl();
              }
            }}
            placeholder="https:// … add a reference url"
            aria-label="Reference URL"
          />
          <button className="mini tiny" onClick={addUrl}>
            + url
          </button>
          {urls.length > 0 && (
            <span className="filechips">
              {urls.map((u) => (
                <button
                  key={u}
                  className="filechip"
                  title="Remove"
                  onClick={() => setUrls((prev) => prev.filter((x) => x !== u))}
                >
                  {u.replace(/^https?:\/\//, "").slice(0, 34)}
                  <span className="x">×</span>
                </button>
              ))}
            </span>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          accept=".pdf,.txt,.md,.markdown,image/*,text/*,application/pdf"
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {overCap && (
        <div className="warn">
          <span>
            <span className="w-ic">⚠</span>
            Reference payload is {formatBytes(totalBytes)} — over the{" "}
            {formatBytes(REFERENCE_SOFT_CAP_BYTES)} soft cap. Generation may be
            slower.
          </span>
          <button className="linkish" onClick={() => setCapDialogOpen(true)}>
            Continue anyway
          </button>
        </div>
      )}

      <div className="build-row">
        <button
          className="btn inline"
          onClick={onBuildClick}
          disabled={!topic.trim() || building}
        >
          {building ? "Building…" : "Build course"}
        </button>
        <AgentConfigPicker
          label="architect"
          config={architectCfg ?? DEFAULT_ARCHITECT_CONFIG}
          defaultEffort={DEFAULT_ARCHITECT_CONFIG.effort ?? "max"}
          onChange={setArchitectCfg}
        />
      </div>

      <ConfirmDialog
        open={capDialogOpen}
        onOpenChange={setCapDialogOpen}
        title="Over the soft cap"
        description={`Total reference payload is ${formatBytes(totalBytes)}, over the ${formatBytes(REFERENCE_SOFT_CAP_BYTES)} soft cap. Generation may be slower or hit hard API limits. Continue anyway?`}
        confirmLabel="Continue anyway"
        onConfirm={() => void doBuild()}
      />
      </div>

      <hr className="rule" />
      <span className="list-head">Courses</span>
      <div>
        {courses.map((c, i) => (
          <CourseRow
            key={c.id}
            course={c}
            index={i}
            liveStats={c.status === "generating" ? liveStats[c.id] : undefined}
            onRetry={retry}
          />
        ))}
        {courses.length === 0 && (
          <p className="empty-note">
            {listError ?? "No courses yet — derive something."}
          </p>
        )}
      </div>

    </Frame>
  );
}

function CourseRow({
  course: c,
  index,
  liveStats,
  onRetry,
}: {
  course: CourseListItem;
  index: number;
  liveStats?: JobStats;
  onRetry: (id: string) => void;
}) {
  const done = c.solvedCount + c.revealedCount;
  const pct = c.nodeCount > 0 ? Math.round((done / c.nodeCount) * 100) : 0;
  const generating = c.status === "generating";
  return (
    <div
      className="course-row"
      // staggered entrance index, capped so the cascade stays under ~400ms
      style={{ "--i": Math.min(index, 12) } as React.CSSProperties}
    >
      <Link href={`/courses/${c.id}`} className="topic">
        {c.topic}
      </Link>
      <span className="meta">
        <span className="m-bar">
          {c.status !== "rejected" && (
            <Progress.Root className="bar" value={pct}>
              <Progress.Indicator
                className="bar-fill"
                // full-width fill slid into place — progress animates
                // transform, never width
                style={{ transform: `translateX(-${100 - pct}%)` }}
              />
            </Progress.Root>
          )}
        </span>
        <span className="m-count">
          {generating
            ? liveStats
              ? `${liveStats.nodesCreated} node${liveStats.nodesCreated === 1 ? "" : "s"}`
              : `${done}/?`
            : c.status !== "rejected" && `${done}/${c.nodeCount}`}
        </span>
        <span className="m-pill">
          <StatusPill course={c} />
        </span>
        <span className="m-cost">
          {generating && liveStats
            ? formatUsd(liveStats.usageSoFar.costUsd)
            : c.costUsd > 0 && formatUsd(c.costUsd)}
        </span>
        <span className="m-act">
          {(c.status === "failed" ||
            c.status === "rejected" ||
            c.status === "cancelled") && (
            <button className="mini tiny" onClick={() => onRetry(c.id)}>
              Retry
            </button>
          )}
        </span>
      </span>
    </div>
  );
}

function StatusPill({ course: c }: { course: CourseListItem }) {
  if (c.status === "ready") return <span className="pill ready">ready</span>;
  if (c.status === "generating")
    return <span className="pill gen">generating</span>;
  if (c.status === "failed") return <span className="pill fail">failed</span>;
  if (c.status === "cancelled")
    return <span className="pill cancel">cancelled</span>;
  // rejected — reason inline via tooltip
  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <span className="pill rej">declined</span>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className="tip" sideOffset={6}>
            {c.rejectionReason ?? "No reason given"}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
