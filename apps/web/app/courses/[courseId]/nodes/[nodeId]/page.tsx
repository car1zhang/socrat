"use client";

import type {
  ChatTurn,
  JudgeConfig,
  NodeDetail,
  PublicNode,
} from "@socrat/shared";
import { DEFAULT_JUDGE_CONFIG, isTerminal } from "@socrat/shared";
import * as Collapsible from "@radix-ui/react-collapsible";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { AgentConfigPicker } from "../../../../../components/AgentConfigPicker";
import { ConfirmDialog } from "../../../../../components/ConfirmDialog";
import { DiagramCard, SafeSvg } from "../../../../../components/DiagramCard";
import { Frame } from "../../../../../components/Frame";
import { Markdown } from "../../../../../components/Markdown";
import { useToast } from "../../../../../components/Toaster";
import { ABORTED, api, formatUsd } from "../../../../../lib/api";
import { activePath, inactiveBranchCounts } from "../../../../../lib/chatPath";
import { nodeCost } from "../../../../../lib/cost";
import { shortModel } from "../../../../../lib/models";
import { useSseEvent, useSseStatus } from "../../../../../lib/useSse";

const STATUS_TEXT: Record<PublicNode["status"], string> = {
  unvisited: "unvisited",
  in_progress: "in progress",
  solved: "solved",
  revealed: "revealed",
};

export default function NodePage({
  params,
}: {
  params: Promise<{ courseId: string; nodeId: string }>;
}) {
  const { courseId, nodeId } = use(params);
  const { toast } = useToast();
  const { epoch } = useSseStatus();
  const router = useRouter();

  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  /** Live prefix of the judge's streamed reply (display hint only). */
  const [streamText, setStreamText] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const [skipOpen, setSkipOpen] = useState(false);
  const [decomposeOpen, setDecomposeOpen] = useState(false);
  const [decomposeReason, setDecomposeReason] = useState("");
  const [cancelDecomposeOpen, setCancelDecomposeOpen] = useState(false);
  // set only at the moment the solution unlocks in this session — drives the
  // reveal pane's celebratory (solve) vs matter-of-fact (skip) entrance;
  // revisiting an already-terminal node renders the pane without ceremony
  const [unlockAnim, setUnlockAnim] = useState<"solve" | "skip" | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);
  // Caps the chat column's height at the problem column's rendered height on
  // wide screens (>900px, matching .node-layout's stacking breakpoint) so
  // long threads scroll internally instead of outgrowing their sibling.
  // Null on narrow screens (stacked layout) or before the problem card mounts.
  const [chatMaxHeight, setChatMaxHeight] = useState<number | null>(null);
  const problemSyncCleanup = useRef<() => void>(() => {});
  const problemRef = useCallback((el: HTMLDivElement | null) => {
    problemSyncCleanup.current();
    if (!el) {
      problemSyncCleanup.current = () => {};
      return;
    }
    const mq = window.matchMedia("(min-width: 901px)");
    const sync = () => setChatMaxHeight(mq.matches ? el.offsetHeight : null);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    mq.addEventListener("change", sync);
    problemSyncCleanup.current = () => {
      ro.disconnect();
      mq.removeEventListener("change", sync);
    };
  }, []);
  // App Router reuses this component across node navigations — every state
  // write from an async response must check it still belongs to this node.
  const nodeKey = `${courseId}/${nodeId}`;
  const keyRef = useRef(nodeKey);
  keyRef.current = nodeKey;
  const loadSeq = useRef(0);

  useEffect(() => {
    // navigating to another node: drop the previous node's state and kill
    // any in-flight judge stream
    abortRef.current?.abort();
    abortRef.current = null;
    loadSeq.current++;
    setDetail(null);
    setError(null);
    setInput("");
    setSending(false);
    setStreamText("");
    setUnlockAnim(null);
    sendingRef.current = false;
    return () => abortRef.current?.abort();
  }, [nodeKey]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const res = await api.getNode(courseId, nodeId);
    if (seq !== loadSeq.current) return; // superseded by a newer load
    if (res.ok) {
      setDetail(res.data);
      setError(null);
    } else {
      setError(res.error);
    }
  }, [courseId, nodeId]);

  useEffect(() => {
    void load();
  }, [load, epoch]);

  useSseEvent((ev) => {
    if (ev.type === "node.decomposed" && ev.nodeId === nodeId) void load();
    // A decompose that ends without inserting (cancelled or failed) broadcasts
    // only job.progress; refetch so decompositionPending clears without a
    // reload. Cheap and only while we're actually showing the pending state.
    else if (
      ev.type === "job.progress" &&
      ev.courseId === courseId &&
      detail?.decompositionPending
    ) {
      void load();
    }
  });

  // Escape → back to the graph (unless a dialog/select/input owns the key)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (skipOpen || decomposeOpen) return;
      const el = document.activeElement;
      if (
        el instanceof HTMLElement &&
        (el.tagName === "TEXTAREA" ||
          el.tagName === "INPUT" ||
          el.closest('[data-state="open"]'))
      ) {
        el.blur();
        return;
      }
      router.push(`/courses/${courseId}`);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, courseId, skipOpen, decomposeOpen]);

  const turnCount = detail?.chat.turns.length ?? 0;
  const prevTurnCount = useRef(0);
  useEffect(() => {
    const el = threadRef.current;
    if (el) {
      // jump on the initial load, glide on subsequent turns (unless the
      // user prefers reduced motion)
      const smooth =
        prevTurnCount.current > 0 &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    }
    prevTurnCount.current = turnCount;
  }, [turnCount]);

  // keep the streaming bubble in view as deltas grow it (instant, not
  // smooth — smooth scrolls queue up and lag behind a fast stream)
  useEffect(() => {
    if (streamText) {
      threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight });
    }
  }, [streamText]);

  async function send() {
    const content = input.trim();
    if (!content || sendingRef.current || !detail) return;
    const key = keyRef.current;
    const hadSolution = detail.node.solution != null;
    const prevActiveId = detail.chat.activeId;
    sendingRef.current = true;
    setSending(true);
    setStreamText("");
    setInput("");

    // optimistic user bubble — visible immediately, swapped for the
    // committed userTurn on the terminal frame
    const tempId = `optimistic-${Date.now()}`;
    const optimistic: ChatTurn = {
      id: tempId,
      parentId: prevActiveId,
      role: "user",
      content,
      verdict: null,
      diagrams: [],
      citations: [],
      usage: null,
      model: null,
      createdAt: new Date().toISOString(),
    };
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            chat: {
              ...prev.chat,
              turns: [...prev.chat.turns, optimistic],
              activeId: tempId,
            },
          }
        : prev,
    );

    const ac = new AbortController();
    abortRef.current = ac;
    const res = await api.sendMessage(
      courseId,
      nodeId,
      content,
      (fullText) => {
        if (keyRef.current === key) setStreamText(fullText);
      },
      ac.signal,
    );
    if (keyRef.current !== key || (!res.ok && res.status === ABORTED)) return; // navigated away
    abortRef.current = null;
    sendingRef.current = false;
    setSending(false);
    setStreamText("");
    if (res.ok) {
      if (!hadSolution && res.data.node.solution != null) setUnlockAnim("solve");
      setDetail((prev) => {
        if (!prev) return prev;
        // drop the optimistic turn, then merge committed turns by id — the
        // committed judgeTurn replaces the streamed text wholesale (streamed
        // deltas may include abandoned tool-retry attempts)
        const withoutTemp = prev.chat.turns.filter((t) => t.id !== tempId);
        const seen = new Set(withoutTemp.map((t) => t.id));
        const fresh = res.data.turns.filter((t) => !seen.has(t.id));
        return {
          ...prev,
          node: res.data.node,
          chat: {
            ...prev.chat,
            turns: [...withoutTemp, ...fresh],
            activeId: res.data.activeId,
          },
        };
      });
    } else {
      // nothing committed — remove the optimistic bubble and give the user
      // their words back
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              chat: {
                ...prev.chat,
                turns: prev.chat.turns.filter((t) => t.id !== tempId),
                activeId:
                  prev.chat.activeId === tempId
                    ? prevActiveId
                    : prev.chat.activeId,
              },
            }
          : prev,
      );
      setInput(content);
      if (res.status === 409) {
        toast({ title: "A turn is already in flight for this node", tag: "ERR" });
      } else {
        toast({ title: `Send failed — ${res.error}`, tag: "ERR" });
      }
    }
  }

  async function revert(turnId: string, focusAfter: boolean) {
    if (sendingRef.current) return; // no head moves while a turn is in flight
    const key = keyRef.current;
    const res = await api.revertNode(courseId, nodeId, turnId);
    if (keyRef.current !== key) return;
    if (res.ok) {
      setDetail(res.data);
      if (focusAfter) inputRef.current?.focus();
    } else {
      toast({ title: `Revert failed — ${res.error}`, tag: "ERR" });
    }
  }

  async function skip() {
    if (sendingRef.current) return;
    const key = keyRef.current;
    const hadSolution = detail?.node.solution != null;
    const res = await api.skipNode(courseId, nodeId);
    if (keyRef.current !== key) return;
    if (res.ok) {
      if (!hadSolution && res.data.solution != null) setUnlockAnim("skip");
      setDetail((prev) => (prev ? { ...prev, node: res.data } : prev));
    } else {
      toast({ title: `Skip failed — ${res.error}`, tag: "ERR" });
    }
  }

  async function decompose() {
    const reason = decomposeReason.trim();
    setDecomposeReason("");
    const key = keyRef.current;
    const res = await api.decomposeNode(
      courseId,
      nodeId,
      reason.length > 0 ? reason : undefined,
    );
    if (keyRef.current !== key) return;
    if (res.ok) {
      setDetail((prev) => (prev ? { ...prev, decompositionPending: true } : prev));
      toast({ title: "Decomposition queued — prerequisites incoming", tag: "BUILD" });
    } else {
      toast({ title: `Decompose failed — ${res.error}`, tag: "ERR" });
    }
  }

  async function cancelDecompose() {
    const key = keyRef.current;
    const res = await api.cancelCourse(courseId, nodeId);
    if (keyRef.current !== key) return;
    if (res.ok) {
      setDetail((prev) =>
        prev ? { ...prev, decompositionPending: false } : prev,
      );
      toast({ title: "Decomposition cancelled", tag: "DEL" });
    } else if (res.status === 409) {
      // Decompose finished in the click→cancel gap; refetch to the real state
      // (the node.decomposed event/load will clear pending).
      void load();
    } else {
      toast({ title: `Cancel failed — ${res.error}`, tag: "ERR" });
    }
  }

  async function updateJudgeConfig(config: JudgeConfig) {
    // optimistic — the selects reflect the change immediately
    setDetail((prev) =>
      prev ? { ...prev, node: { ...prev.node, judgeConfig: config } } : prev,
    );
    const key = keyRef.current;
    const res = await api.putJudgeConfig(courseId, nodeId, config);
    if (keyRef.current !== key) return;
    if (res.ok) {
      // take only judgeConfig — the node may have advanced (e.g. a send
      // solved it) while the PUT was in flight
      setDetail((prev) =>
        prev
          ? { ...prev, node: { ...prev.node, judgeConfig: res.data.judgeConfig } }
          : prev,
      );
    } else {
      toast({ title: `Judge config failed — ${res.error}`, tag: "ERR" });
      void load();
    }
  }

  const node = detail?.node;
  const cost = detail ? nodeCost(detail) : undefined;
  const costLine = cost && (
    <>
      {" · judge "}
      {formatUsd(cost.judgeUsd)}
      {cost.architectUsd > 0 && <> · architect {formatUsd(cost.architectUsd)}</>}
    </>
  );

  return (
    <Frame
      path={`socrat/courses/${courseId}/nodes/${nodeId}`}
      back={{ href: `/courses/${courseId}`, label: "graph" }}
      busy={sending}
      right={
        node ? (
          node.kind === "consolidation" ? (
            <>
              finale · {node.name}
              {costLine}
            </>
          ) : (
            <>
              {node.recommendedOrder != null && `#${node.recommendedOrder} · `}
              {node.name} · <b>{STATUS_TEXT[node.status]}</b>
              {costLine}
            </>
          )
        ) : undefined
      }
    >
      {!detail && !error && <p className="empty-note">Loading node…</p>}
      {error && (
        <>
          <p className="err-text">{error}</p>
          <button className="mini" onClick={() => void load()}>
            Retry
          </button>
        </>
      )}

      {detail && node && node.kind === "consolidation" && (
        <Consolidation node={node} courseId={courseId} />
      )}

      {detail && node && node.kind === "concept" && (
        <div className="node-layout">
          <div className="problem-card" ref={problemRef}>
            <span className="eyebrow">Problem</span>
            <h4>{node.name}</h4>
            <Markdown text={node.problem} />
            {node.diagrams
              .filter((d) => d.kind === "problem")
              .map((d) => (
                <DiagramCard key={d.id} svg={d.svg} caption={d.caption} />
              ))}
            {node.solution === null ? (
              <div className="locked">
                <span className="lock">◈</span> Solution script
                {node.hasLockedSolutionDiagrams ? " + diagrams" : ""} — hidden
                until derived or skipped
              </div>
            ) : (
              <Collapsible.Root
                // starts collapsed on phones (unless it just unlocked in this
                // session) so the chat isn't pushed below a wall of script;
                // mounts client-side only, after the detail fetch, so window
                // is always available here
                defaultOpen={
                  unlockAnim !== null ||
                  !window.matchMedia("(max-width: 700px)").matches
                }
                className={
                  unlockAnim === "solve"
                    ? "reveal unfold-solve"
                    : unlockAnim === "skip"
                      ? "reveal unfold-skip"
                      : "reveal"
                }
              >
                <Collapsible.Trigger asChild>
                  <button className="reveal-toggle">
                    <span className="eyebrow">
                      Architect&apos;s reasoning —{" "}
                      {node.status === "solved" ? "revealed" : "revealed by skip"}
                    </span>
                    <span className="chev">▾</span>
                  </button>
                </Collapsible.Trigger>
                <Collapsible.Content className="reveal-body">
                  <Markdown text={node.solution} />
                  {node.diagrams
                    .filter((d) => d.kind === "solution")
                    .map((d) => (
                      <DiagramCard key={d.id} svg={d.svg} caption={d.caption} />
                    ))}
                </Collapsible.Content>
              </Collapsible.Root>
            )}
          </div>

          <Chat
            detail={detail}
            input={input}
            setInput={setInput}
            sending={sending}
            streamText={streamText}
            inputRef={inputRef}
            threadRef={threadRef}
            maxHeight={chatMaxHeight}
            onSend={() => void send()}
            onRevert={(id, focus) => void revert(id, focus)}
            onSkip={() => setSkipOpen(true)}
            onDecompose={() => setDecomposeOpen(true)}
            onCancelDecompose={() => setCancelDecomposeOpen(true)}
            onJudgeConfig={(c) => void updateJudgeConfig(c)}
          />
        </div>
      )}

      <ConfirmDialog
        open={skipOpen}
        onOpenChange={setSkipOpen}
        title="Skip this node?"
        description="The Architect's reasoning script and solution diagrams unlock immediately, and the node is marked revealed. This can't be undone."
        confirmLabel="Skip & reveal"
        onConfirm={() => void skip()}
      />
      <ConfirmDialog
        open={decomposeOpen}
        onOpenChange={setDecomposeOpen}
        title="Decompose this node?"
        description="The Architect inserts prerequisite nodes into the graph. Once you finish them, the original problem is re-posed here with what you established."
        confirmLabel="Decompose"
        danger
        onConfirm={() => void decompose()}
      >
        <textarea
          rows={2}
          value={decomposeReason}
          onChange={(e) => setDecomposeReason(e.target.value)}
          placeholder="Optional: what feels out of reach?"
          aria-label="Decomposition reason"
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={cancelDecomposeOpen}
        onOpenChange={setCancelDecomposeOpen}
        title="Cancel this decomposition?"
        description="Stop the Architect mid-run? Tokens spent so far stay in the cost ledger; you can decompose again afterwards."
        confirmLabel="Cancel decomposition"
        danger
        onConfirm={() => void cancelDecompose()}
      />
    </Frame>
  );
}

function Chat({
  detail,
  input,
  setInput,
  sending,
  streamText,
  inputRef,
  threadRef,
  maxHeight,
  onSend,
  onRevert,
  onSkip,
  onDecompose,
  onCancelDecompose,
  onJudgeConfig,
}: {
  detail: NodeDetail;
  input: string;
  setInput: (v: string) => void;
  sending: boolean;
  streamText: string;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  threadRef: React.RefObject<HTMLDivElement | null>;
  /** Caps the column's height to match the problem card beside it; null =
   * unbounded (narrow/stacked layout). */
  maxHeight: number | null;
  onSend: () => void;
  onRevert: (turnId: string, focusAfter: boolean) => void;
  onSkip: () => void;
  onDecompose: () => void;
  onCancelDecompose: () => void;
  onJudgeConfig: (c: JudgeConfig) => void;
}) {
  const node = detail.node;
  const path = activePath(detail.chat);
  // turns present when the chat first rendered get a staggered entrance;
  // anything that appears later (new sends, revert-swapped branches) enters
  // immediately. Chat unmounts on node navigation, so the ref resets.
  const initialTurnIds = useRef<Set<string> | null>(null);
  if (initialTurnIds.current === null) {
    initialTurnIds.current = new Set(path.map((t) => t.id));
  }
  const branchCounts = inactiveBranchCounts(detail.chat, path);
  const inactiveTotal = detail.chat.turns.length - path.length;
  const cfg = node.judgeConfig ?? DEFAULT_JUDGE_CONFIG;
  const terminal = isTerminal(node.status);

  // Auto-grow the composer with its content — including when `input` is
  // cleared externally after a send. CSS caps it at ~20 lines and scrolls.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [input, inputRef]);

  return (
    <div
      className="chat"
      style={maxHeight !== null ? { maxHeight: `${maxHeight}px` } : undefined}
    >
      <div className="chat-head">
        <div className="branch-tabs">
          <span className="tab on">main</span>
          {inactiveTotal > 0 && (
            <span className="tab">
              {inactiveTotal} inactive turn{inactiveTotal === 1 ? "" : "s"} · kept
            </span>
          )}
        </div>
        <AgentConfigPicker
          label="judge"
          config={cfg}
          defaultEffort={DEFAULT_JUDGE_CONFIG.effort ?? "high"}
          onChange={onJudgeConfig}
        />
      </div>

      <div className="thread" ref={threadRef}>
        {path.map((t, i) => (
          <Turn
            key={t.id}
            turn={t}
            stagger={initialTurnIds.current?.has(t.id) ? Math.min(i, 12) : 0}
            branchCount={branchCounts.get(t.id) ?? 0}
            onRevert={onRevert}
            busy={sending}
          />
        ))}
        {sending && (
          <div className="msg judge pending" style={{ "--i": 0 } as React.CSSProperties}>
            <span className="who">judge · {shortModel(cfg.model)}</span>
            <div className="bubble">
              {streamText && <Markdown text={streamText} />}
              <span className="caret" />
            </div>
          </div>
        )}
      </div>

      {detail.decompositionPending && (
        <span className="pending-note">
          decomposition pending — the Architect is inserting prerequisites{" "}
          <button className="mini tiny hot" onClick={onCancelDecompose}>
            cancel
          </button>
        </span>
      )}

      <div className="chat-controls">
        <textarea
          ref={inputRef}
          className="chat-input"
          rows={1}
          value={input}
          disabled={sending}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder="Propose an answer…"
          aria-label="Message"
        />
        <button
          className="btn inline"
          onClick={onSend}
          disabled={sending || input.trim() === ""}
          aria-label="Send"
          title="Send"
        >
          <span className="btn-label">Send</span>
          <span className="btn-icon" aria-hidden="true">➤</span>
        </button>
        {!terminal && (
          <button
            className="mini"
            onClick={onSkip}
            disabled={sending}
            aria-label="Skip"
            title="Skip"
          >
            <span className="btn-label">Skip</span>
            <span className="btn-icon" aria-hidden="true">»</span>
          </button>
        )}
        {!terminal && (
          <button
            className="mini hot"
            onClick={onDecompose}
            disabled={detail.decompositionPending || sending}
            aria-label="Decompose"
            title="Decompose"
          >
            <span className="btn-label">Decompose</span>
            <span className="btn-icon" aria-hidden="true">⑂</span>
          </button>
        )}
      </div>
    </div>
  );
}

function Turn({
  turn: t,
  stagger,
  branchCount,
  onRevert,
  busy,
}: {
  turn: ChatTurn;
  /** entrance-cascade index (0 = enter immediately) */
  stagger: number;
  branchCount: number;
  onRevert: (turnId: string, focusAfter: boolean) => void;
  busy: boolean;
}) {
  const staggerStyle = { "--i": stagger } as React.CSSProperties;
  const branchMarker = branchCount > 0 && (
    <div className="reverted-note">
      {branchCount} inactive branch{branchCount === 1 ? "" : "es"} beyond this
      point · kept
    </div>
  );

  if (t.role === "system") {
    return (
      <>
        <div className="sysline" style={staggerStyle}>
          <span className="sys-tag">system</span>
          <Markdown text={t.content} />
        </div>
        {branchMarker}
      </>
    );
  }

  const verdictPill =
    t.verdict === "correct" ? (
      <span className="verdict ok">correct</span>
    ) : t.verdict === "not_quite" ? (
      <span className="verdict nq">not quite</span>
    ) : t.verdict === "decompose" ? (
      <span className="verdict dc">decompose</span>
    ) : null;

  return (
    <>
      <div
        className={
          t.role === "user"
            ? "msg user"
            : t.verdict === "correct"
              ? "msg correct"
              : "msg judge"
        }
        style={staggerStyle}
      >
        <span className="who">
          {t.role === "user" ? "you" : `judge · ${shortModel(t.model)}`}
          {verdictPill}
        </span>
        <div className="bubble">
          <Markdown text={t.content} />
          {t.diagrams.map((svg, i) => (
            <div key={i} className="diagram-ph" style={{ marginTop: 8 }}>
              <SafeSvg svg={svg} />
            </div>
          ))}
          {t.citations.length > 0 && (
            <div className="cite-chips">
              {t.citations.map((c, i) => (
                <a
                  key={i}
                  className="cite-chip"
                  href={c.url}
                  target="_blank"
                  rel="noreferrer"
                  title={c.citedText ?? c.title}
                >
                  {c.title || c.url}
                </a>
              ))}
            </div>
          )}
        </div>
        <div className="msg-actions">
          <button className="a" disabled={busy} onClick={() => onRevert(t.id, true)}>
            <i>⑂</i> branch
          </button>
          <button className="a" disabled={busy} onClick={() => onRevert(t.id, false)}>
            <i>↺</i> revert here
          </button>
        </div>
      </div>
      {branchMarker}
    </>
  );
}

function Consolidation({
  node,
  courseId,
}: {
  node: PublicNode;
  courseId: string;
}) {
  return (
    <div className="consol">
      <span className="eyebrow">The map of the territory you just walked</span>
      <h4>{node.name}</h4>
      <Markdown text={node.solution ?? ""} counterArrows />
      {node.diagrams.map((d) => (
        <DiagramCard key={d.id} svg={d.svg} caption={d.caption} />
      ))}
      <Link href={`/courses/${courseId}`} className="btn ghost">
        Course complete — back to graph
      </Link>
    </div>
  );
}
