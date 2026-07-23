// Must be first: sets ANTHROPIC_API_KEY (and friends) from apps/server/.env
// before any agent module is evaluated.
import "./env.js";

import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyError } from "fastify";
import { recoverOrphanedJobs } from "./jobs.js";
import { registerCourseRoutes } from "./routes/courses.js";
import { registerEventRoutes } from "./routes/events.js";
import { registerNodeRoutes } from "./routes/nodes.js";

const PORT = Number(process.env.PORT ?? 5050);
// Default loopback-only. For the iOS app, bind the Mac's Tailscale IP:
// `npm run dev:tailnet` (nothing is exposed on LAN or publicly).
// `||` not `??`: HOST="" would make Node bind ALL interfaces on a no-auth
// server — treat empty the same as unset.
const HOST = process.env.HOST || "127.0.0.1";

const app = Fastify({ logger: true });

await app.register(cors, {
  // Any localhost port, so `next dev` falling back from 3000 still works.
  origin: [/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/],
  // @fastify/cors ≥9 defaults to the CORS-safelisted GET/HEAD/POST only,
  // which makes browsers reject the preflight for our PUT/DELETE routes.
  methods: ["GET", "HEAD", "POST", "PUT", "DELETE"],
});

await app.register(multipart, {
  // Generous server-side cap; the ~20MB reference soft cap is a client-side
  // bypassable warning, not a server limit.
  limits: { fileSize: 100 * 1024 * 1024 },
});

// Keep every response — including Fastify-generated errors (bad JSON,
// unknown routes, store failures) — in the shared ApiResult envelope.
app.setErrorHandler((error: FastifyError, request, reply) => {
  request.log.error(error);
  reply
    .status(error.statusCode ?? 500)
    .send({ ok: false, error: error.message });
});
app.setNotFoundHandler((request, reply) => {
  reply
    .status(404)
    .send({ ok: false, error: `${request.method} ${request.url} not found` });
});

app.get("/health", async () => ({ ok: true }));

registerCourseRoutes(app);
registerNodeRoutes(app);
registerEventRoutes(app);

await recoverOrphanedJobs();
await app.listen({ port: PORT, host: HOST });
