# socrat

A self-serve web app for the SP (Socratic Problem) teaching protocol. You type a topic
(optionally attaching PDFs, text, images, or URLs); an **Architect** agent builds a full course
as a DAG of problem→solution nodes in Socratic form; you then walk the graph deriving each
concept yourself in a per-node chat with a **Judge** agent — correct answers reveal the
Architect's hidden reasoning script, stuck nodes decompose into prerequisite subgraphs and
re-pose the original problem once those are established. Everything persists to the local
filesystem, so any course can be resumed at any time. Full spec:
`~/designs/socrat-sp-platform.spec.md`.

## Layout

- `packages/shared` — `@socrat/shared`: zod schemas and DTOs shared by both apps (consumed as raw TS source, no build step). The reveal gate (`toPublicNode`) lives here.
- `apps/server` — Fastify API on `http://127.0.0.1:5050` (`tsx`): routes, in-process job runner, SSE hub, agent loops (`src/agents/`), filesystem store.
- `apps/web` — Next.js (App Router) + Tailwind v4 + Radix primitives on `http://localhost:3030`.

## Setup

```sh
# apps/server/.env (gitignored) must contain:
# ANTHROPIC_API_KEY=sk-ant-...

npm install        # once, at the repo root
npm run dev        # server (5050) and web (3030) together
npm run dev:tailnet # same, but the API binds the Mac's Tailscale IP (for the iOS app)
npm run typecheck  # typecheck all workspaces
```

### iOS app

`ios/` is a native SwiftUI iPhone app (iOS 17+, no dependencies) that talks to the same
API over Tailscale. Build: `cd ios && xcodegen generate`, open `Socrat.xcodeproj`, Cmd+R
to a device. Run the server with `npm run dev:tailnet` and point the app's Settings →
Server at the printed `http://<tailscale-ip>:5050` URL (that IP is also the app's default).
The wire contract is documented in `ios/API.md`; canonical types stay in `packages/shared`.

### Demo course without spending tokens

```sh
cd apps/server && npx tsx scripts/seed.ts
```

Seeds a complete fake course (`seed0001`, "How RTP delivers real-time audio") straight to disk:
mixed node statuses, a decomposed-and-reposed node, branched chats with verdicts/diagrams/citations,
summaries, and job records. Idempotent — rerun to reset it.

## Data

Everything lives under `apps/server/data/` (gitignored):

```
courses/<courseId>/
  course.json          # topic, status, edges, reference items
  reference/           # uploaded files
  nodes/<nodeId>.json  # problem, hidden solution script, diagrams, status
  chats/<nodeId>.json  # branching chat tree (flat turns + parentId + activeId)
  summaries/<nodeId>.json
  transcripts/         # raw agent transcripts, for debugging
jobs.json              # job records with usage/cost
```

## API

| Route | Purpose |
| --- | --- |
| `POST /api/courses` | multipart: topic + files + urls → 202, async generation |
| `GET /api/courses` / `GET /api/courses/:id` | list / detail (nodes reveal-gated, cost totals, live job snapshot) |
| `POST /api/courses/:id/retry` | regenerate a failed/rejected/cancelled course |
| `POST /api/courses/:id/cancel` | kill the course's active Architect job (queued or running); `{nodeId}` narrows to that node's decompose |
| `DELETE /api/courses/:id` | delete a course; cancels its active job first |
| `GET .../nodes/:nodeId` | node + full chat tree + decomposition state |
| `POST .../nodes/:nodeId/messages` | one Judge turn (verdict commits atomically) |
| `POST .../skip` · `.../decompose` · `.../revert` | reveal / insert prerequisites / move chat head |
| `PUT .../judge-config` | per-node judge model/effort override |
| `GET /api/events` | SSE: course ready/rejected/failed/cancelled, decompositions, live generation progress |

Un-revealed solution scripts never leave the server — every node response passes through
`toPublicNode`.

## Models

- **Architect** — `claude-fable-5`, max effort, web search: feasibility gate, course DAG, decompositions.
- **Judge** — `claude-sonnet-5` high by default; switchable per node (fable-5 / opus-4.8 / haiku-4.5).
- **Summarizer** — `claude-haiku-4-5`: per-node summaries fed into future agent context.

## UI

Three skins (notebook / minimal / cyberpunk), each with paired light and dark modes — one
CSS-token system keyed by `data-skin` × `data-theme`, persisted to `localStorage`.
