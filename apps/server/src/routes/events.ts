import type { FastifyInstance } from "fastify";
import { addClient } from "../sse.js";

export function registerEventRoutes(app: FastifyInstance): void {
  // The reply is hijacked by the hub and stays open until the client drops.
  app.get("/api/events", (request, reply) => {
    addClient(reply);
  });
}
