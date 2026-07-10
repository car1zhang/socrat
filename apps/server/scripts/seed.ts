/**
 * Seed a complete, realistic fixture course on disk so the web UI can be
 * browser-verified with zero API spend. Idempotent: wipes and recreates the
 * fixed course id on every run.
 *
 * Usage (from apps/server): npx tsx scripts/seed.ts
 */
import {
  computeCostUsd,
  type ChatTurn,
  type Citation,
  type Course,
  type CourseNode,
  type Diagram,
  type Job,
  type NodeStatus,
  type Usage,
} from "@socrat/shared";
import { appendTurn, revertTo } from "../src/chatTree.js";
import {
  addEdge,
  courseDir,
  deleteCourse,
  newId,
  nowIso,
  recomputeRecommendedOrder,
  updateChat,
  updateJobs,
  writeCourse,
  writeNode,
  writeSummary,
} from "../src/courseStore.js";

const COURSE_ID = "seed0001";
const JUDGE_MODEL = "claude-sonnet-5";
const ARCHITECT_MODEL = "claude-fable-5";

function minutesAgo(min: number): string {
  return new Date(Date.now() - min * 60_000).toISOString();
}

function usage(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadInputTokens = 0,
  cacheCreationInputTokens = 0,
): Usage {
  const base = {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
  };
  return { ...base, costUsd: computeCostUsd(model, base) };
}

type NewTurn = Omit<ChatTurn, "id" | "parentId" | "createdAt">;

function userTurn(content: string): NewTurn {
  return {
    role: "user",
    content,
    verdict: null,
    diagrams: [],
    citations: [],
    usage: null,
    model: null,
  };
}

function judgeTurn(
  content: string,
  verdict: ChatTurn["verdict"],
  opts: { diagrams?: string[]; citations?: Citation[]; usage?: Usage } = {},
): NewTurn {
  return {
    role: "judge",
    content,
    verdict,
    diagrams: opts.diagrams ?? [],
    citations: opts.citations ?? [],
    usage: opts.usage ?? usage(JUDGE_MODEL, 1400, 260),
    model: JUDGE_MODEL,
  };
}

function systemTurn(content: string): NewTurn {
  return {
    role: "system",
    content,
    verdict: null,
    diagrams: [],
    citations: [],
    usage: null,
    model: null,
  };
}

// ---------------------------------------------------------------------------
// SVGs (currentColor strokes so they follow the active skin)
// ---------------------------------------------------------------------------

const SEQ_PROBLEM_SVG = `<svg viewBox="0 0 240 70" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="10" y="25" width="34" height="24" rx="3"/><rect x="66" y="25" width="34" height="24" rx="3"/><rect x="122" y="25" width="34" height="24" rx="3"/><rect x="178" y="25" width="34" height="24" rx="3"/><text x="27" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">3</text><text x="83" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">1</text><text x="139" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">4</text><text x="195" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">2</text><text x="120" y="14" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">arrival order at the receiver</text></svg>`;

const SEQ_SOLUTION_SVG = `<svg viewBox="0 0 240 70" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="10" y="25" width="34" height="24" rx="3"/><rect x="66" y="25" width="34" height="24" rx="3"/><rect x="122" y="25" width="34" height="24" rx="3" stroke-dasharray="4 3"/><rect x="178" y="25" width="34" height="24" rx="3"/><text x="27" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">1</text><text x="83" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">2</text><text x="139" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">3?</text><text x="195" y="42" text-anchor="middle" font-size="12" fill="currentColor" stroke="none">4</text><text x="120" y="14" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">sorted by sequence number — the gap is visible</text></svg>`;

const JITTER_PROBLEM_SVG = `<svg viewBox="0 0 240 80" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="10" y1="25" x2="230" y2="25"/><line x1="10" y1="60" x2="230" y2="60"/><g stroke-width="2"><line x1="30" y1="18" x2="30" y2="32"/><line x1="52" y1="18" x2="52" y2="32"/><line x1="94" y1="18" x2="94" y2="32"/><line x1="102" y1="18" x2="102" y2="32"/><line x1="170" y1="18" x2="170" y2="32"/><line x1="30" y1="53" x2="30" y2="67"/><line x1="70" y1="53" x2="70" y2="67"/><line x1="110" y1="53" x2="110" y2="67"/><line x1="150" y1="53" x2="150" y2="67"/><line x1="190" y1="53" x2="190" y2="67"/></g><text x="120" y="12" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">packets arrive irregularly</text><text x="120" y="78" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">the speaker needs samples on a fixed cadence</text></svg>`;

const JITTER_SOLUTION_SVG = `<svg viewBox="0 0 240 80" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="80" y="22" width="80" height="36" rx="3"/><line x1="10" y1="40" x2="80" y2="40"/><line x1="160" y1="40" x2="230" y2="40"/><line x1="100" y1="30" x2="100" y2="50" stroke-dasharray="2 2"/><line x1="120" y1="30" x2="120" y2="50" stroke-dasharray="2 2"/><line x1="140" y1="30" x2="140" y2="50" stroke-dasharray="2 2"/><text x="120" y="14" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">reservoir of depth B between network and speaker</text><text x="120" y="74" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">irregular in · regular out</text></svg>`;

const JITTER_CHAT_SVG = `<svg viewBox="0 0 220 60" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><polyline points="10,45 50,45 70,15 90,45 130,45 150,25 170,45 210,45"/><line x1="10" y1="52" x2="210" y2="52" stroke-dasharray="3 3"/><text x="110" y="10" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">per-packet network delay over time</text></svg>`;

const CONSOL_SVG = `<svg viewBox="0 0 260 80" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="8" y="28" width="54" height="26" rx="3"/><rect x="104" y="28" width="60" height="26" rx="3"/><rect x="202" y="28" width="50" height="26" rx="3"/><line x1="62" y1="41" x2="104" y2="41"/><line x1="164" y1="41" x2="202" y2="41"/><text x="35" y="45" text-anchor="middle" font-size="9" fill="currentColor" stroke="none">network</text><text x="134" y="45" text-anchor="middle" font-size="9" fill="currentColor" stroke="none">jitter buffer</text><text x="227" y="45" text-anchor="middle" font-size="9" fill="currentColor" stroke="none">speaker</text><text x="130" y="14" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">reorder · wait · conceal · play on time</text></svg>`;

// Animated pair for seed-jitter: SMIL packets arriving on an irregular
// cadence (problem) and a CSS-driven reservoir that drains on a regular
// cadence (solution). Both loop indefinitely on a 4s cycle.
const JITTER_PROBLEM_ANIM_SVG = `<svg viewBox="0 0 240 80" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="10" y1="60" x2="230" y2="60"/><text x="120" y="14" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">packets arrive irregularly</text><text x="120" y="76" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">the speaker needs samples on a fixed cadence</text><circle cx="10" cy="60" r="5" fill="currentColor" stroke="none"><animate attributeName="cx" values="10;230" dur="4s" begin="0s" repeatCount="indefinite"/></circle><circle cx="10" cy="60" r="5" fill="currentColor" stroke="none"><animate attributeName="cx" values="10;230" dur="4s" begin="0.4s" repeatCount="indefinite"/></circle><circle cx="10" cy="60" r="5" fill="currentColor" stroke="none"><animate attributeName="cx" values="10;230" dur="4s" begin="1.6s" repeatCount="indefinite"/></circle><circle cx="10" cy="60" r="5" fill="currentColor" stroke="none"><animate attributeName="cx" values="10;230" dur="4s" begin="2s" repeatCount="indefinite"/></circle><circle cx="10" cy="60" r="5" fill="currentColor" stroke="none"><animate attributeName="cx" values="10;230" dur="4s" begin="3.5s" repeatCount="indefinite"/></circle></svg>`;

const JITTER_SOLUTION_ANIM_SVG = `<svg viewBox="0 0 240 80" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5"><style>@keyframes drain { 0% { transform: translateX(0px); opacity: 1; } 85% { opacity: 1; } 100% { transform: translateX(150px); opacity: 0; } } @keyframes tick { 0%, 100% { opacity: 0.2; } 50% { opacity: 1; } } .pkt { animation: drain 3s linear infinite; } .pkt.p2 { animation-delay: 1s; } .pkt.p3 { animation-delay: 2s; } .out { animation: tick 1s ease-in-out infinite; } .out.o2 { animation-delay: 0.33s; } .out.o3 { animation-delay: 0.66s; }</style><rect x="80" y="22" width="80" height="36" rx="3"/><line x1="10" y1="40" x2="80" y2="40"/><circle class="pkt" cx="80" cy="40" r="4" fill="currentColor" stroke="none"/><circle class="pkt p2" cx="80" cy="40" r="4" fill="currentColor" stroke="none"/><circle class="pkt p3" cx="80" cy="40" r="4" fill="currentColor" stroke="none"/><line class="out" x1="180" y1="30" x2="180" y2="50"/><line class="out o2" x1="200" y1="30" x2="200" y2="50"/><line class="out o3" x1="220" y1="30" x2="220" y2="50"/><text x="120" y="14" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">reservoir of depth B between network and speaker</text><text x="120" y="74" text-anchor="middle" font-size="10" fill="currentColor" stroke="none">irregular in · regular out</text></svg>`;

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

interface SeedNode {
  id: string;
  kind: CourseNode["kind"];
  name: string;
  problem: string;
  solution: string;
  status: NodeStatus;
  diagrams: Diagram[];
  insertedBy: string | null;
  decompositionState: CourseNode["decompositionState"];
  /** Minutes ago, for deterministic createdAt ordering. */
  age: number;
}

const NODES: SeedNode[] = [
  {
    id: "seed-seq",
    kind: "concept",
    name: "Sequence Numbers",
    problem:
      "UDP hands the receiver a stream of audio packets — some arrive out of order, and some never arrive at all. The receiver must reconstruct the original order *and* notice what's missing. What is the minimal thing the sender must stamp on every packet to make both possible, and why can't arrival order alone do the job?",
    solution:
      "Arrival order carries no information: the network is free to reorder. The sender must add its own ordering — a per-packet counter, incremented by one for every packet sent. Sorting by that counter restores the original order, and any gap in the numbers is a positive signal that a packet is missing (not merely late-and-coming). RTP does exactly this with a 16-bit sequence number; it wraps, so receivers compare with modular arithmetic. Note what the sequence number deliberately does *not* say: when to play anything — that's the timestamp's job.",
    status: "solved",
    diagrams: [
      {
        id: "seed-seq-d1",
        kind: "problem",
        svg: SEQ_PROBLEM_SVG,
        caption: "Four packets, as the network delivered them.",
      },
      {
        id: "seed-seq-d2",
        kind: "solution",
        svg: SEQ_SOLUTION_SVG,
        caption: "Sorted by sequence number, the gap at 3 becomes visible.",
      },
    ],
    insertedBy: null,
    decompositionState: null,
    age: 118,
  },
  {
    id: "seed-reorder",
    kind: "concept",
    name: "Reordering at the Receiver",
    problem:
      "You have sequence numbers. Packet 5 arrives, then packet 7. Do you play 7? You can't know whether 6 is lost or merely slow. What discipline must the receiver adopt, and what does that discipline inevitably cost?",
    solution:
      "The receiver must *wait*: hold 7 aside and give 6 a grace period to show up. Reordering is therefore not free — every out-of-order packet you fix costs you delay equal to how long you were willing to wait. This is the first appearance of the central trade of real-time transport: reliability bought with latency. The receiver needs a holding area ordered by sequence number, and a rule for when to give up on a hole and move on.",
    status: "solved",
    diagrams: [],
    insertedBy: null,
    decompositionState: null,
    age: 116,
  },
  {
    id: "seed-ts",
    kind: "concept",
    name: "RTP Timestamps",
    problem:
      "Sequence numbers order packets, so why does RTP carry a second, separate counter — the timestamp? Consider a phone call where nobody talks for ten seconds and the sender, sensibly, sends nothing. When speech resumes, what does the receiver need to know that sequence numbers cannot tell it?",
    solution:
      "Sequence numbers are dense — they count packets, not time. During silence suppression no packets are sent, so the sequence number advances by one across a ten-second gap. The receiver needs to know *where in media time* each packet belongs, or it would butt the resumed speech directly against the old audio and eat the pause. The RTP timestamp counts sampling instants (e.g. ticks of an 8 kHz clock), so a ten-second silence advances it by 80,000 even though the sequence number advances by 1. Ordering and scheduling are different questions; RTP answers them with different fields.",
    status: "revealed",
    diagrams: [],
    insertedBy: null,
    decompositionState: null,
    age: 114,
  },
  {
    id: "seed-late",
    kind: "concept",
    name: "Late Packets Are Lost Packets",
    problem:
      "A packet arrives perfectly intact — checksum fine, contents complete — but arrives *late*. In a file transfer it would still be useful. In a live call it is garbage. Make precise the sense in which a late packet and a lost packet are the same thing to a real-time receiver.",
    solution:
      "Real-time audio gives every packet a deadline: the playout instant of the samples it carries. The speaker cannot pause — when a packet's instant arrives, either its samples are present or something else (silence, concealment) is played in their place. A packet arriving after its instant has already been rendered has nothing left to contribute; the receiver drops it on arrival. So 'lost' in the real-time sense means 'not here by the deadline' — the network losing it and the network delivering it late are indistinguishable in effect. This single idea is why real-time transport does not retransmit by default: a retransmission that would arrive past the deadline is wasted work.",
    status: "solved",
    diagrams: [],
    insertedBy: null,
    decompositionState: "reposed",
    age: 112,
  },
  {
    id: "seed-deadline",
    kind: "concept",
    name: "The Playout Deadline",
    problem:
      "A speaker consumes samples at a fixed cadence — 8,000 per second, no pauses, no bursts. Given that the receiver decided to start playout at some instant t₀, derive the exact deadline faced by the packet carrying timestamp T. What happens to the deadline if playout has started and the network suddenly slows down?",
    solution:
      "Once t₀ is chosen, the whole schedule is determined: the samples at media timestamp T must be in hand by wall-clock time t₀ + (T − T₀)/rate. Every packet's deadline is fixed the moment playout begins — nothing downstream can move it, because the speaker will not wait. If the network slows, packets start missing deadlines that were set before the slowdown; the only remedies are concealment (this course's loss node) or re-choosing t₀ (a playout-point adjustment, audible as a glitch or a stretch). The deadline is where wall-clock time and media time are welded together.",
    status: "solved",
    diagrams: [],
    insertedBy: "seed-late",
    decompositionState: null,
    age: 100,
  },
  {
    id: "seed-jitter",
    kind: "concept",
    name: "The Jitter Buffer",
    problem:
      "Network delay is not constant: one packet takes 20 ms, the next 60 ms, the next 25 ms. The speaker, meanwhile, demands samples on a perfectly regular cadence. Derive the mechanism that reconciles an irregular arrival process with a regular consumption process — and name the price it pays.",
    solution:
      "Insert a reservoir between the network and the speaker: deliberately delay playout of the *first* packet by some budget B, and let arrivals accumulate in a buffer ordered by timestamp. A packet whose network delay exceeds its neighbours' merely drains the reservoir a little instead of causing a gap; the buffer absorbs delay *variation* up to B. The price is exactly B of extra end-to-end latency, paid by every packet including the punctual ones. Sizing B is the whole game: too small and jitter spills through as dropouts, too large and the conversation develops that talk-over-each-other satellite feel. Adaptive jitter buffers re-estimate delay variance continuously and slide the playout point during silences.",
    status: "in_progress",
    diagrams: [
      {
        id: "seed-jitter-d1",
        kind: "problem",
        svg: JITTER_PROBLEM_SVG,
        caption: "Irregular arrivals above; the cadence the speaker demands below.",
      },
      {
        id: "seed-jitter-d2",
        kind: "solution",
        svg: JITTER_SOLUTION_SVG,
        caption: "The reservoir: pay B of latency, absorb up to B of jitter.",
      },
      {
        id: "seed-jitter-d3",
        kind: "problem",
        svg: JITTER_PROBLEM_ANIM_SVG,
        caption: "Animated: five packets, launched evenly, arriving on their own schedule.",
        brief:
          "SMIL animation. Five packets travel left-to-right along the network line at a shared 4s duration but staggered begin offsets (0, 0.4, 1.6, 2, 3.5s), so on-screen spacing between them visibly bunches and stretches — that unevenness is the jitter the node is about. Loop indefinitely.",
      },
      {
        id: "seed-jitter-d4",
        kind: "solution",
        svg: JITTER_SOLUTION_ANIM_SVG,
        caption: "Animated: the reservoir absorbs the irregular input; output ticks stay regular.",
        brief:
          "CSS @keyframes animation. Packets drain across the reservoir rect on staggered delays (irregular input), while three tick marks downstream pulse on a perfectly even 1s cycle (regular output) — the contrast between the two rhythms is the point. Loop indefinitely.",
      },
    ],
    insertedBy: null,
    decompositionState: null,
    age: 110,
  },
  {
    id: "seed-clock",
    kind: "concept",
    name: "Sampling Clock vs Wall Clock",
    problem:
      "The RTP timestamp on a packet reads 160,000. How many seconds is that? Trick question — but why is it a trick question, and what extra piece of information turns media time into wall time?",
    solution:
      "The timestamp counts *samples*, not seconds; 160,000 means nothing until you know the clock rate of the codec (at 8 kHz it's 20 s of media, at 48 kHz it's 3.33 s). RTP deliberately keeps media time abstract so one protocol serves every codec. Converting to wall time additionally requires an anchor — a known (wall clock, RTP timestamp) pair — which is exactly what RTCP sender reports provide, and how audio and video streams with different clock rates get lip-synced against each other.",
    status: "unvisited",
    diagrams: [],
    insertedBy: null,
    decompositionState: null,
    age: 108,
  },
  {
    id: "seed-loss",
    kind: "concept",
    name: "Concealing What Never Arrived",
    problem:
      "Despite the jitter buffer, a deadline arrives and the packet for it is simply not there. The speaker will not wait. Enumerate the receiver's options in the half-millisecond it has, and reason about why 'play silence' — the obvious answer — is audibly the worst common one.",
    solution:
      "The receiver must synthesize *something* for the missing 20 ms. Silence turns a single lost packet into a hard click — the waveform discontinuity is itself an artifact louder than the gap. Better: repeat the previous packet's samples with decaying gain, or extrapolate the pitch cycle forward (packet loss concealment), which exploits the short-horizon predictability of speech. Modern codecs like Opus build concealment and even forward error correction into the codec itself, because the codec knows the signal model. The lesson: at real-time deadlines, a plausible guess beats an honest gap.",
    status: "unvisited",
    diagrams: [],
    insertedBy: null,
    decompositionState: null,
    age: 106,
  },
  {
    id: "seed-consol",
    kind: "consolidation",
    name: "The RTP Receiver, Assembled",
    problem: "",
    solution:
      "## The map of the territory\n\nYou derived a real-time receiver from one constraint: **the speaker never waits**. Sequence numbers restore order and expose gaps; timestamps place packets in media time (and made silence suppression possible); the playout deadline welds media time to the wall clock; the jitter buffer buys smoothness with latency; concealment papers over what still misses its deadline. Every piece is a different answer to variance the network refuses to hide.\n\n## Extensions\n\n- **RTCP** — the control channel that carries the wall-clock anchors, loss statistics, and jitter estimates receivers report back.\n- **Adaptive playout** — sliding the playout point mid-call during silences; the modern replacement for fixed buffers.\n- **FEC and RED** — spending bandwidth instead of latency to survive loss.\n- **WebRTC's NetEq** — a production-grade adaptive jitter buffer + concealment engine worth reading.\n\n## Further reading\n\n- RFC 3550, *RTP: A Transport Protocol for Real-Time Applications* — the primary source; §5 for the header fields you derived.\n- RFC 6716, *Definition of the Opus Audio Codec* — concealment and FEC designed into a codec.\n- Perkins, *RTP: Audio and Video for the Internet* — the standard book-length treatment.",
    status: "unvisited",
    diagrams: [
      {
        id: "seed-consol-d1",
        kind: "problem",
        svg: CONSOL_SVG,
        caption: "The assembled receive path.",
      },
    ],
    insertedBy: null,
    decompositionState: null,
    age: 95,
  },
];

const EDGES: Array<[string, string]> = [
  // Diamond: seq → (reorder, ts) → jitter
  ["seed-seq", "seed-reorder"],
  ["seed-seq", "seed-ts"],
  ["seed-reorder", "seed-jitter"],
  ["seed-ts", "seed-jitter"],
  ["seed-reorder", "seed-late"],
  // Inserted by decomposition: prerequisite edge INTO the decomposed node.
  ["seed-deadline", "seed-late"],
  ["seed-late", "seed-jitter"],
  ["seed-ts", "seed-clock"],
  ["seed-jitter", "seed-loss"],
  ["seed-clock", "seed-consol"],
  ["seed-loss", "seed-consol"],
];

const SUMMARIES: Record<string, string> = {
  "seed-seq":
    "Derived by the user in one attempt: arrival order carries no information, so the sender must stamp a per-packet counter; sorting by it restores order and gaps in it are the loss signal. Key insight: ordering must be sender-asserted, never inferred. No tangents.",
  "seed-reorder":
    "User derived that fixing reordering requires holding packets and waiting out holes, and named the cost (latency) unprompted. Key insight: reliability is bought with delay. No tangents.",
  "seed-ts":
    "Skipped — solution revealed directly. The script explains why sequence numbers (dense, count packets) cannot schedule playout, and why a sample-counting timestamp survives silence suppression. Treat as established but not user-derived.",
  "seed-late":
    "Initially stuck (proposed playing late packets on arrival); decomposed into The Playout Deadline, then solved cleanly on re-pose: late ≡ lost because a packet's contribution expires at its playout instant. Key insight: real-time transport doesn't retransmit because deadlines make late delivery worthless.",
  "seed-deadline":
    "Inserted as a prerequisite of Late Packets Are Lost Packets; user derived t₀ + (T − T₀)/rate directly. Key insight: choosing the first playout instant fixes every subsequent deadline; the speaker's cadence is the immovable constraint.",
};

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

function repoBullet(nodeId: string, name: string): string {
  const s = SUMMARIES[nodeId];
  return s ? `- **${name}**: ${s}` : `- **${name}**`;
}

async function seedChats(): Promise<void> {
  // Solved nodes: short correct-verdict chats.
  const solvedChats: Array<[string, string, string]> = [
    [
      "seed-seq",
      "Arrival order is meaningless since the network can shuffle packets, so the sender has to number them itself — a counter bumped once per packet. The receiver sorts by it, and a hole in the numbering *is* the loss signal.",
      "Exactly. The counter has to come from the sender because only the sender knows the true order — and you got the second half too: gaps are information, not just absence. That's RTP's 16-bit sequence number. The reveal below walks through the wraparound detail.",
    ],
    [
      "seed-reorder",
      "You can't play 7 immediately — 6 might just be slow. So you hold 7 and wait some bounded time for 6, and the waiting is the price: every reorder you repair costs latency.",
      "Correct, and you volunteered the trade-off before I could poke at it: reliability bought with delay is the recurring bargain of this whole course. Reveal unlocked.",
    ],
    [
      "seed-deadline",
      "If playout starts at t₀ with the first packet's timestamp T₀, then the packet stamped T has to arrive by t₀ + (T − T₀)/rate, because the speaker eats samples at exactly `rate` per second and won't stall.",
      "That's the formula, derived rather than memorized: pick t₀ and every deadline in the call is already fixed. Notice what this means for a mid-call slowdown — the deadlines don't move, the misses just start. Reveal unlocked.",
    ],
  ];
  for (const [nodeId, attempt, confirm] of solvedChats) {
    await updateChat(COURSE_ID, nodeId, (chat) => {
      const a = appendTurn(chat, chat.activeId, userTurn(attempt));
      const b = appendTurn(
        a.tree,
        a.turn.id,
        judgeTurn(confirm, "correct", {
          usage: usage(JUDGE_MODEL, 1600, 340, 900),
        }),
      );
      return b.tree;
    });
  }

  // Reposed parent (seed-late): attempt → decompose verdict → system re-pose
  // (matching the jobs.ts climb-back-up format) → attempt → correct.
  const late = NODES.find((n) => n.id === "seed-late")!;
  const reposeContent = [
    "[Back to the original problem]",
    "",
    "You've now established:",
    "",
    repoBullet("seed-deadline", "The Playout Deadline"),
    "",
    "With that in place, the original problem again:",
    "",
    late.problem,
  ].join("\n");
  await updateChat(COURSE_ID, "seed-late", (chat) => {
    const a = appendTurn(
      chat,
      chat.activeId,
      userTurn(
        "If a packet shows up late but intact, couldn't the receiver just play it as soon as it arrives? Better late than never?",
      ),
    );
    const b = appendTurn(
      a.tree,
      a.turn.id,
      judgeTurn(
        "There's a prerequisite hiding under this question: 'late' relative to *what*? Before we can say what lateness costs, we need to pin down exactly when a packet must be played. Let's establish that first — I'm inserting it as a prerequisite.",
        "decompose",
        { usage: usage(JUDGE_MODEL, 1500, 280, 800) },
      ),
    );
    const c = appendTurn(b.tree, b.turn.id, systemTurn(reposeContent));
    const d = appendTurn(
      c.tree,
      c.turn.id,
      userTurn(
        "Now it's clear: every packet has a playout instant fixed at t₀, and the speaker renders *something* at that instant no matter what. A packet arriving after its instant has nothing left to contribute — its slot was already filled. So late and lost are the same event from the receiver's side.",
      ),
    );
    const e = appendTurn(
      d.tree,
      d.turn.id,
      judgeTurn(
        "That's the equivalence, stated precisely: 'lost' means 'absent at the deadline', and the network losing a packet or merely delaying it past the deadline are indistinguishable in effect. This is also why RTP doesn't retransmit by default — you derived the reason yourself. Reveal unlocked.",
        "correct",
        { usage: usage(JUDGE_MODEL, 2100, 380, 1200) },
      ),
    );
    return e.tree;
  });

  // In-progress node (seed-jitter): user → not_quite (diagram + citation +
  // usage) → user, plus an inactive branch (alternate judge reply) off the
  // first user turn.
  await updateChat(COURSE_ID, "seed-jitter", (chat) => {
    const u1 = appendTurn(
      chat,
      chat.activeId,
      userTurn(
        "Why not just play each packet the moment it arrives? The delays mostly average out.",
      ),
    );
    const j1 = appendTurn(
      u1.tree,
      u1.turn.id,
      judgeTurn(
        "Averages are exactly the wrong lens here — the speaker doesn't consume the *average* packet, it consumes every packet at a fixed instant. Look at the delay trace below: when the 60 ms spike hits after a run of 20 ms packets, what does play-on-arrival produce at the speaker during those extra 40 ms?",
        "not_quite",
        {
          diagrams: [JITTER_CHAT_SVG],
          citations: [
            {
              title:
                "RFC 3550 — RTP: A Transport Protocol for Real-Time Applications",
              url: "https://datatracker.ietf.org/doc/html/rfc3550",
              citedText:
                "The interarrival jitter is defined to be the mean deviation (smoothed absolute value) of the difference D in packet spacing at the receiver compared to the sender.",
            },
          ],
          usage: usage(JUDGE_MODEL, 1800, 420, 1000),
        },
      ),
    );
    const u2 = appendTurn(
      j1.tree,
      j1.turn.id,
      userTurn(
        "A gap — 40 ms of nothing to play. So the fix would be… hold every packet in a small reservoir first, so the spike drains the reservoir instead of starving the speaker?",
      ),
    );
    // Inactive branch: an alternate (regenerated) judge reply off u1.
    const alt = appendTurn(
      u2.tree,
      u1.turn.id,
      judgeTurn(
        "Consider a concrete trace before trusting the average: packets sent every 20 ms, delays 20, 20, 60, 20 ms. Write down the arrival times and the times the speaker needs each packet. Where does play-on-arrival break?",
        "not_quite",
        { usage: usage(JUDGE_MODEL, 1750, 360, 1000) },
      ),
    );
    return revertTo(alt.tree, u2.turn.id);
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Idempotent: wipe the fixture course and its old job records.
  await deleteCourse(COURSE_ID);

  const createdAt = minutesAgo(120);
  const course: Course = {
    id: COURSE_ID,
    topic: "How RTP delivers real-time audio",
    status: "ready",
    rejectionReason: null,
    architectConfig: null,
    overview:
      "Starting from one immovable constraint — the speaker never waits — this course derives the whole receive path of real-time audio: sender-asserted ordering, media-time timestamps, playout deadlines, the jitter buffer's latency-for-smoothness trade, and concealment for what still misses. Eight concepts, one assembled picture at the end.",
    edges: [],
    reference: [
      {
        id: newId(),
        type: "url",
        name: "https://datatracker.ietf.org/doc/html/rfc3550",
        bytes: null,
        storedAs: null,
      },
    ],
    createdAt,
    updatedAt: createdAt,
  };
  await writeCourse(course);

  for (const seed of NODES) {
    const node: CourseNode = {
      id: seed.id,
      kind: seed.kind,
      name: seed.name,
      problem: seed.problem,
      solution: seed.solution,
      status: seed.status,
      recommendedOrder: null,
      judgeConfig: null,
      diagrams: seed.diagrams,
      insertedBy: seed.insertedBy,
      decompositionState: seed.decompositionState,
      createdAt: minutesAgo(seed.age),
    };
    await writeNode(COURSE_ID, node);
  }

  for (const [fromId, toId] of EDGES) {
    await addEdge(COURSE_ID, { fromId, toId });
  }

  await seedChats();

  for (const [nodeId, text] of Object.entries(SUMMARIES)) {
    await writeSummary(COURSE_ID, {
      nodeId,
      text,
      createdAt: minutesAgo(90),
    });
  }

  const genJob: Job = {
    id: "seedjob1",
    type: "generate_course",
    status: "done",
    courseId: COURSE_ID,
    nodeId: null,
    error: null,
    usage: usage(ARCHITECT_MODEL, 48_000, 31_000, 130_000, 9_000),
    createdAt: minutesAgo(120),
    startedAt: minutesAgo(119),
    finishedAt: minutesAgo(112),
  };
  const decompJob: Job = {
    id: "seedjob2",
    type: "decompose_node",
    status: "done",
    courseId: COURSE_ID,
    nodeId: "seed-late",
    error: null,
    usage: usage(ARCHITECT_MODEL, 21_000, 8_500, 60_000, 3_000),
    createdAt: minutesAgo(101),
    startedAt: minutesAgo(101),
    finishedAt: minutesAgo(99),
  };
  await updateJobs((jobs) => [
    ...jobs.filter((j) => j.courseId !== COURSE_ID),
    genJob,
    decompJob,
  ]);

  await recomputeRecommendedOrder(COURSE_ID);

  console.log(
    `Seeded course ${COURSE_ID}: ${NODES.length} nodes (${
      NODES.filter((n) => n.kind === "concept").length
    } concept + 1 consolidation), ${EDGES.length} edges, ` +
      `${Object.keys(SUMMARIES).length} summaries, 2 job records.`,
  );
  console.log(`Data dir: ${courseDir(COURSE_ID)}`);
  console.log(`Timestamp: ${nowIso()}`);
}

await main();
