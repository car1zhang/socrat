"use client";

import type { SseEvent } from "@socrat/shared";
import { SseEventSchema } from "@socrat/shared";
import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useToast } from "../components/Toaster";
import { api, API_BASE } from "./api";

type Listener = (ev: SseEvent) => void;

interface SseCtx {
  subscribe: (fn: Listener) => () => void;
  connected: boolean;
  /** Bumped on every (re)connect — depend on it to refetch statuses. */
  epoch: number;
}

const Ctx = createContext<SseCtx>({
  subscribe: () => () => {},
  connected: false,
  epoch: 0,
});

export function SseProvider({ children }: { children: ReactNode }) {
  const listeners = useRef(new Set<Listener>());
  const [connected, setConnected] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const { toast } = useToast();
  const router = useRouter();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const routerRef = useRef(router);
  routerRef.current = router;

  useEffect(() => {
    const es = new EventSource(`${API_BASE}/api/events`);
    es.onopen = () => {
      setConnected(true);
      setEpoch((e) => e + 1);
    };
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => {
      let ev: SseEvent;
      try {
        // schema-validate so malformed/unknown payloads never reach listeners
        const parsed = SseEventSchema.safeParse(JSON.parse(m.data as string));
        if (!parsed.success) return;
        ev = parsed.data;
      } catch {
        return;
      }
      for (const fn of listeners.current) fn(ev);

      // global toasts (job.progress feeds panels, never toasts)
      if (ev.type === "course.ready") {
        void api.listCourses().then((res) => {
          const topic = res.ok
            ? res.data.find((c) => c.id === ev.courseId)?.topic
            : undefined;
          toastRef.current({
            title: topic ? `Course ready — ${topic}` : "Course ready",
            actionLabel: "View",
            onAction: () => routerRef.current.push(`/courses/${ev.courseId}`),
          });
        });
      } else if (ev.type === "course.rejected") {
        toastRef.current({ title: `Course declined — ${ev.reason}` });
      } else if (ev.type === "course.failed") {
        toastRef.current({ title: `Generation failed — ${ev.error}` });
      } else if (ev.type === "course.cancelled") {
        toastRef.current({ title: "Generation cancelled" });
      } else if (ev.type === "node.decomposed") {
        toastRef.current({
          title: `Decomposition ready — +${ev.insertedNodeIds.length} prerequisite${ev.insertedNodeIds.length === 1 ? "" : "s"}`,
          actionLabel: "View",
          onAction: () =>
            routerRef.current.push(`/courses/${ev.courseId}/nodes/${ev.nodeId}`),
        });
      }
    };
    return () => es.close();
  }, []);

  return (
    <Ctx.Provider
      value={{
        subscribe: (fn) => {
          listeners.current.add(fn);
          return () => listeners.current.delete(fn);
        },
        connected,
        epoch,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useSseStatus() {
  const { connected, epoch } = useContext(Ctx);
  return { connected, epoch };
}

/** Subscribe to SSE events for the lifetime of the component. */
export function useSseEvent(handler: Listener) {
  const { subscribe } = useContext(Ctx);
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => subscribe((ev) => ref.current(ev)), [subscribe]);
}
