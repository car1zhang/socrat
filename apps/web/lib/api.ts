import type {
  ApiResult,
  ArchitectConfig,
  CourseDetail,
  CourseListItem,
  CreateCourseResponse,
  JudgeConfig,
  JudgeTurnResponse,
  NodeDetail,
  PublicNode,
} from "@socrat/shared";

// Same-origin by default: /api/* is rewritten to the Fastify server in
// next.config.ts, so the app works through a single tunnel/port.
export const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "";

/** ApiResult plus the HTTP status so callers can special-case (e.g. 409). */
export type Fetched<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status: number };

async function request<T>(path: string, init?: RequestInit): Promise<Fetched<T>> {
  try {
    const res = await fetch(`${API_BASE}${path}`, init);
    const body = (await res.json().catch(() => null)) as ApiResult<T> | null;
    if (body?.ok) return { ok: true, data: body.data };
    return {
      ok: false,
      error: body && !body.ok ? body.error : `HTTP ${res.status}`,
      status: res.status,
    };
  } catch {
    return {
      ok: false,
      error: "Could not reach the server. Is it running on port 5050?",
      status: 0,
    };
  }
}

function postJson<T>(path: string, payload: unknown): Promise<Fetched<T>> {
  return request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export const api = {
  /** Omitting architectConfig stores null on the course (= default). */
  createCourse(
    topic: string,
    urls: string[],
    files: File[],
    architectConfig?: ArchitectConfig,
  ) {
    const fd = new FormData();
    fd.append("topic", topic);
    if (urls.length > 0) fd.append("urls", JSON.stringify(urls));
    if (architectConfig) {
      fd.append("architectConfig", JSON.stringify(architectConfig));
    }
    for (const f of files) fd.append("files", f, f.name);
    return request<CreateCourseResponse>("/api/courses", {
      method: "POST",
      body: fd,
    });
  },
  listCourses: () => request<CourseListItem[]>("/api/courses"),
  getCourse: (courseId: string) =>
    request<CourseDetail>(`/api/courses/${courseId}`),
  /** Omitting architectConfig keeps the course's stored config. */
  retryCourse: (courseId: string, architectConfig?: ArchitectConfig) =>
    postJson<unknown>(
      `/api/courses/${courseId}/retry`,
      architectConfig ? { architectConfig } : {},
    ),
  /** Cancel the course's active Architect job; nodeId narrows the cancel to
   * that node's decompose job. */
  cancelCourse: (courseId: string, nodeId?: string) =>
    postJson<{ courseId: string }>(
      `/api/courses/${courseId}/cancel`,
      nodeId ? { nodeId } : {},
    ),
  deleteCourse: (courseId: string) =>
    request<{ courseId: string }>(`/api/courses/${courseId}`, {
      method: "DELETE",
    }),
  getNode: (courseId: string, nodeId: string) =>
    request<NodeDetail>(`/api/courses/${courseId}/nodes/${nodeId}`),
  sendMessage: sendMessageStream,
  skipNode: (courseId: string, nodeId: string) =>
    request<PublicNode>(`/api/courses/${courseId}/nodes/${nodeId}/skip`, {
      method: "POST",
    }),
  decomposeNode: (courseId: string, nodeId: string, reason?: string) =>
    postJson<{ jobId: string }>(
      `/api/courses/${courseId}/nodes/${nodeId}/decompose`,
      reason ? { reason } : {},
    ),
  revertNode: (courseId: string, nodeId: string, turnId: string) =>
    postJson<NodeDetail>(`/api/courses/${courseId}/nodes/${nodeId}/revert`, {
      turnId,
    }),
  putJudgeConfig: (courseId: string, nodeId: string, config: JudgeConfig) =>
    request<PublicNode>(`/api/courses/${courseId}/nodes/${nodeId}/judge-config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    }),
};

/** Frames of the streamed POST .../messages response. */
type StreamFrame =
  | { type: "delta"; text: string }
  | { type: "done"; data: JudgeTurnResponse }
  | { type: "error"; error: string };

/** Sentinel status for an intentionally aborted stream (navigation). */
export const ABORTED = -1;

/**
 * POST .../messages with a streamed response. Pre-flight failures are plain
 * JSON (400/404/409, detected via content-type); otherwise the body is
 * text/event-stream `data: <json>\n\n` frames — zero or more deltas (a live
 * prefix of the judge's message, display hint only) then exactly one
 * terminal `done` (committed JudgeTurnResponse) or `error` (nothing
 * committed; HTTP status is still 200). A stream that ends without a
 * terminal frame (dev-server restart) reports as a retryable error.
 */
async function sendMessageStream(
  courseId: string,
  nodeId: string,
  content: string,
  onDelta?: (fullText: string) => void,
  signal?: AbortSignal,
): Promise<Fetched<JudgeTurnResponse>> {
  try {
    const res = await fetch(
      `${API_BASE}/api/courses/${courseId}/nodes/${nodeId}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
        signal,
      },
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      const body = (await res.json().catch(() => null)) as
        | ApiResult<JudgeTurnResponse>
        | null;
      if (body?.ok) return { ok: true, data: body.data };
      return {
        ok: false,
        error: body && !body.ok ? body.error : `HTTP ${res.status}`,
        status: res.status,
      };
    }

    const reader = res.body?.getReader();
    if (!reader) return { ok: false, error: "Empty response stream", status: 0 };
    const decoder = new TextDecoder();
    let buf = "";
    let streamed = "";
    let terminal: Fetched<JudgeTurnResponse> | null = null;
    while (terminal === null) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const rawFrame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const payload = rawFrame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("");
        if (!payload) continue;
        let frame: StreamFrame;
        try {
          frame = JSON.parse(payload) as StreamFrame;
        } catch {
          continue; // malformed frame — skip, wait for the terminal
        }
        if (frame.type === "delta") {
          streamed += frame.text;
          onDelta?.(streamed);
        } else if (frame.type === "done") {
          terminal = { ok: true, data: frame.data };
          break;
        } else if (frame.type === "error") {
          terminal = { ok: false, error: frame.error, status: 200 };
          break;
        }
      }
    }
    void reader.cancel().catch(() => {});
    if (terminal) return terminal;
    // stream closed with no terminal frame — retryable
    return {
      ok: false,
      error: "The stream ended before a result arrived — try again",
      status: 0,
    };
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      return { ok: false, error: "aborted", status: ABORTED };
    }
    return {
      ok: false,
      error: "Could not reach the server. Is it running on port 5050?",
      status: 0,
    };
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}
