import type { FastifyReply } from "fastify";
import type { SseEvent } from "@socrat/shared";

/**
 * Tiny SSE hub: routes hand connections in via addClient, the job runner and
 * judge side effects fan events out via broadcast. Events are notifications
 * only — disk is the source of truth, so a dropped connection just refetches.
 */

const clients = new Set<FastifyReply>();

const PING_INTERVAL_MS = 25_000;

// Any localhost port, mirroring the CORS policy in index.ts (EventSource
// requests bypass the @fastify/cors hook once the reply is hijacked).
const ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * Hijack the reply and write event-stream headers (200, no-cache, CORS
 * origin). After this the caller owns the raw socket: write SSE frames with
 * reply.raw.write and finish with reply.raw.end. Also used by the streamed
 * judge-turn route.
 */
export function openEventStream(reply: FastifyReply): void {
  reply.hijack();
  const headers: Record<string, string> = {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  };
  const origin = reply.request.headers.origin;
  if (origin && ORIGIN_RE.test(origin)) {
    headers["access-control-allow-origin"] = origin;
  }
  reply.raw.writeHead(200, headers);
}

export function addClient(reply: FastifyReply): void {
  openEventStream(reply);
  reply.raw.write(": connected\n\n");

  clients.add(reply);
  const ping = setInterval(() => {
    reply.raw.write(": ping\n\n");
  }, PING_INTERVAL_MS);

  reply.request.raw.on("close", () => {
    clearInterval(ping);
    clients.delete(reply);
  });
}

export function broadcast(event: SseEvent): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of clients) {
    client.raw.write(payload);
  }
}
