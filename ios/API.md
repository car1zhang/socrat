# socrat API — iOS wire contract

Canonical reference for every HTTP endpoint the iOS app (`ios/Socrat/`)
consumes. The source of truth is **`packages/shared/src/index.ts`** (zod
schemas) plus the Fastify routes in `apps/server/src/` — this doc
transcribes them, it does not define them independently.

**Change rule**: any change to a shape served to or accepted from a client
lands in the same commit as: the zod schema in `packages/shared`, the route
in `apps/server/src/routes/`, this file, and `ios/Socrat/Models.swift`.

**optional ⇔ nullable mapping**: a zod field marked `.nullable()` or
`.optional()` becomes a Swift `Optional`. Swift's synthesized `Decodable`
treats a missing key and an explicit `null` identically for an `Optional`
property, so one `Optional` covers both cases and additive nullable fields
never break an old build. Everything else is always present on the wire and
is modeled non-optional in Swift; adding a *required* field to a response is
therefore a breaking change for older app builds.

**Casing**: keys are camelCase on both sides — no `CodingKeys` anywhere in
`Models.swift`. The only remapping is inside enums, where a Swift case name
can't be the wire value (`in_progress`, `not_quite`, `generate_course`,
`claude-sonnet-5`, …); those carry explicit raw values.

**Timestamps**: every `createdAt`/`updatedAt`/`startedAt`/`at` is an
`z.iso.datetime()` string — Node's `toISOString()`, i.e. ISO-8601 **with**
fractional seconds. `JSONDecoder.dateDecodingStrategy = .iso8601` rejects
fractional seconds, so these stay `String` in Swift and are parsed on demand
via `Date(iso:)`. They sort correctly lexicographically.

---

## Envelope

Every route under `/api` wraps its payload:

```jsonc
{ "ok": true,  "data": <T> }      // 2xx
{ "ok": false, "error": "…" }     // any status, incl. Fastify-generated
```

`apps/server/src/index.ts` installs an error handler and a not-found handler
that keep even framework-generated failures (bad JSON, unknown route, store
crash) inside the envelope, so `{ok:false,error}` is the only error shape
the client has to handle.

`GET /health` is the **single exception**: it answers a bare `{"ok": true}`
with no `data`.

`APIClient.unwrap` implements the rule: `{ok:false}` → `SocratError.http`
carrying the status *and* the server's message; a non-2xx body that isn't
the envelope at all (proxy page, empty body) → `SocratError.http` with a
generic message; a `data` payload that fails to decode → `SocratError.message`
naming the exact failing key path.

**Statuses that matter to callers**

| status | where | meaning |
|---|---|---|
| 202 | create / retry / cancel / decompose | accepted, work is queued — the payload is just an id |
| 400 | create, messages, skip, decompose, judge-config | bad input, or the action doesn't apply to a consolidation node |
| 404 | anything with `:courseId` / `:nodeId` | unknown course, node, or turn |
| 409 | retry, cancel, messages, decompose | someone got there first: retry already running, no active job to cancel, turn already in flight, decomposition already pending. Present this as state, not as an error |

---

## Health

### `GET /health` → `{"ok": true}`

Not enveloped, no `data`. Used only by `ConnectionModel` to decide
connected / unreachable and to measure round-trip latency. The client's
standard 5s request+resource timeout applies.

---

## Courses

### `GET /api/courses` → `CourseListItem[]`

Sorted newest-first by `createdAt` server-side.

| key | type | optionality |
|---|---|---|
| `id` | string | always |
| `topic` | string | always |
| `status` | `CourseStatus` | always |
| `rejectionReason` | string | **nullable** |
| `nodeCount` | number | always |
| `solvedCount` | number | always |
| `revealedCount` | number | always |
| `costUsd` | number | always |
| `createdAt` | ISO string | always |

`CourseStatus` = `generating` \| `ready` \| `rejected` \| `failed` \| `cancelled`.

### `POST /api/courses` → **202** `{ "courseId": string }`

`multipart/form-data` only — a non-multipart body 400s. Parts:

| part | kind | required | notes |
|---|---|---|---|
| `topic` | text | **yes** | trimmed server-side; empty ⇒ 400 |
| `urls` | text | no | a JSON array of strings; anything else ⇒ 400. Each becomes a `ReferenceItem` of type `url` |
| `architectConfig` | text | no | JSON `ArchitectConfig`; invalid ⇒ 400. Absent ⇒ the course stores `null` (= `DEFAULT_ARCHITECT_CONFIG`) |
| `files` | file (repeatable) | no | filenames are sanitized and de-duplicated server-side; type is inferred from mimetype/extension into `pdf` \| `image` \| `text` |

Server-side file cap is 100 MB; the ~20 MB `REFERENCE_SOFT_CAP_BYTES` is a
bypassable client-side warning only. A 400 anywhere in the parse deletes the
half-written course directory before replying.

The course is created `generating` and a `generate_course` job is enqueued;
poll `GET /api/courses/:courseId` for the outcome.

### `GET /api/courses/:courseId` → `CourseDetail`

404 when the course doesn't exist.

| key | type | optionality |
|---|---|---|
| `course` | `Course` | always |
| `nodes` | `PublicNode[]` | always, sorted by `recommendedOrder` then `createdAt` |
| `costUsd` | number | always (== `costBreakdown.totalUsd`) |
| `costBreakdown` | `CourseCostBreakdown` | always |
| `activeJob` | `JobProgress` | **nullable** — null when no job is *running* (a merely queued job has no progress yet) |

`Course`:

| key | type | optionality | notes |
|---|---|---|---|
| `id` | string | always | |
| `topic` | string | always | |
| `status` | `CourseStatus` | always | |
| `rejectionReason` | string | nullable | set when `status == rejected` |
| `architectConfig` | `ArchitectConfig` | nullable | null = `DEFAULT_ARCHITECT_CONFIG` |
| `overview` | string | nullable | markdown, written by the Architect on finalize |
| `edges` | `Edge[]` | always | prerequisite edges: derive `fromId` before `toId` |
| `reference` | `ReferenceItem[]` | always | |
| `createdAt` / `updatedAt` | ISO string | always | |

`Edge`: `fromId` (string), `toId` (string). No server-side id — Swift
synthesizes `"\(fromId)->\(toId)"` for `ForEach`.

`ReferenceItem`: `id` (string), `type` (`pdf`\|`text`\|`image`\|`url`),
`name` (string — the original filename, or the URL itself for `url`),
`bytes` (number, **nullable** — null for URLs), `storedAs` (string,
**nullable** — filename under the course's `reference/` dir, null for URLs).

`CourseCostBreakdown`: `generationUsd`, `decompositionUsd`, `judgeUsd`,
`totalUsd` (all numbers, always) and `perNode` (object keyed by node id →
`NodeCost`; nodes with no spend may be absent).

`NodeCost`: `judgeUsd` (number), `architectUsd` (number).

`PublicNode` — the client-safe projection of a course node. For an
un-revealed **concept** node the server strips `solution` to `null` and
filters `diagrams` down to the problem ones, so the app can never leak what
it never received. **Consolidation** nodes are always fully visible.

| key | type | optionality | notes |
|---|---|---|---|
| `id` | string | always | |
| `kind` | `concept` \| `consolidation` | always | |
| `name` | string | always | |
| `problem` | string | always | SP-form statement; empty for consolidation nodes |
| `solution` | string | **nullable** | null while locked |
| `status` | `NodeStatus` | always | `unvisited` \| `in_progress` \| `solved` \| `revealed` |
| `recommendedOrder` | number | **nullable** | 1-based topological display order, guidance only |
| `judgeConfig` | `JudgeConfig` | **nullable** | null = `DEFAULT_JUDGE_CONFIG` |
| `diagrams` | `Diagram[]` | always | problem diagrams always; solution diagrams only once unlocked |
| `insertedBy` | string | **nullable** | id of the node whose decomposition inserted this one |
| `decompositionState` | `pending` \| `reposed` | **nullable** | null = never decomposed |
| `hasLockedSolutionDiagrams` | bool | always | solution diagrams exist but are withheld |
| `createdAt` | ISO string | always | |

`Diagram`: `id` (string), `kind` (`problem`\|`solution`), `svg` (string —
inline SVG markup), `caption` (string, **nullable**), `brief` (string,
**nullable and optional** — the Architect's render brief; absent on
Judge/legacy diagrams).

`JobProgress` (live snapshot of the running Architect job; in-memory
server-side, so it vanishes across a server restart):

| key | type | optionality |
|---|---|---|
| `jobId` | string | always |
| `type` | `generate_course` \| `decompose_node` | always |
| `courseId` | string | always |
| `nodeId` | string | **nullable** (set for `decompose_node`) |
| `startedAt` | ISO string | always |
| `iteration` | number | always |
| `maxIterations` | number | always |
| `nodesCreated` | number | always |
| `usageSoFar` | `Usage` | always |
| `activity` | `ActivityEvent[]` | always, oldest first, capped at `MAX_ACTIVITY_EVENTS` (100) |

`ActivityEvent`: `id` (string), `kind`, `label` (string), `at` (ISO string).
`kind` ∈ `thinking` \| `web_search` \| `tool_call` \| `node_created` \|
`nudge` \| `diagram_rendered` \| `diagram_failed`. **Swift adds an
`unknown` fallback case** so a newer server's extra kind degrades one feed
line instead of failing the whole `CourseDetail` decode — the feed is
decorative.

`JobStats` is `JobProgress` minus `activity` (the per-event payload on the
SSE `job.progress` broadcast; the iOS app polls instead of subscribing, so
it only appears in this doc for completeness).

`Usage`: `inputTokens`, `outputTokens`, `cacheCreationInputTokens`,
`cacheReadInputTokens` (integers), `costUsd` (number). All always present.

### `POST /api/courses/:courseId/retry` → **202** `{ "courseId": string }`

Body: `{ "architectConfig"?: ArchitectConfig }` — omitted keeps the course's
stored config. Wipes the course's content and re-runs the Architect.

- 404 unknown course
- 400 malformed `architectConfig`
- **409** the course isn't `failed`/`rejected`/`cancelled`, **or** a
  concurrent retry claimed it first (the claim is atomic inside the store
  transaction, so a double-tap loses rather than double-wiping)

### `POST /api/courses/:courseId/cancel` → **202** `{ "courseId": string }`

Body: `{ "nodeId"?: string }` — present narrows the cancel to that node's
decompose job; absent cancels the course's active job.

- 404 unknown course
- **409** no active job for this course

### `DELETE /api/courses/:courseId` → **200** `{ "courseId": string }`

Delete implies cancel: any queued/running job is killed and awaited before
the files come off disk. 404 unknown course.

---

## Nodes

All node paths are `/api/courses/:courseId/nodes/:nodeId`.

### `GET …/nodes/:nodeId` → `NodeDetail`

| key | type | optionality |
|---|---|---|
| `node` | `PublicNode` | always |
| `chat` | `ChatTree` | always |
| `decompositionPending` | bool | always |
| `cost` | `NodeCost` | always |

`ChatTree` (pluto shape: flat turns + `parentId`, plus an active head):
`nodeId` (string), `turns` (`ChatTurn[]`), `activeId` (string, **nullable**).
The rendered thread is root→`activeId`; reverting branches the tree rather
than deleting, so `turns` retains abandoned branches. `ChatTree.activePath`
in Swift walks the parent links up from `activeId` and reverses.

`ChatTurn`:

| key | type | optionality | notes |
|---|---|---|---|
| `id` | string | always | |
| `parentId` | string | **nullable** | null for the root turn |
| `role` | `user` \| `judge` \| `system` | always | `system` = the re-posed problem after a climb-back-up |
| `content` | string | always | markdown |
| `verdict` | `correct` \| `not_quite` \| `decompose` | **nullable** | judge turns only |
| `diagrams` | string[] | always | inline SVG markup produced by the judge |
| `citations` | `Citation[]` | always | |
| `usage` | `Usage` | **nullable** | judge turns only |
| `model` | string | **nullable** | the raw wire model id, *not* constrained to `AgentModel` — run it through `shortModel(_:)` for display |
| `createdAt` | ISO string | always | |

`Citation`: `title` (string), `url` (string), `citedText` (string,
**optional**).

### `POST …/nodes/:nodeId/messages` → **streamed**

See "Judge stream" below.

### `POST …/nodes/:nodeId/skip` → `PublicNode`

Reveals the solution without solving (`status` → `revealed`). Idempotent —
a node already in a terminal state comes back unchanged with 200.

- 404 unknown node
- 400 consolidation node (nothing to skip)

### `POST …/nodes/:nodeId/decompose` → **202** `{ "jobId": string }`

Body: `{ "reason"?: string }` — a blank/absent reason becomes
`"user requested decomposition"` server-side. Queues an Architect job that
inserts a prerequisite subgraph beneath this node.

- 404 unknown node
- 400 consolidation node
- **409** a decomposition for this node is already pending

### `POST …/nodes/:nodeId/revert` → `NodeDetail`

Body: `{ "turnId": string }` (required). Moves the chat's active head back
to `turnId`; nothing is deleted, the next message just starts a new branch.

- 404 unknown node, **or** a `turnId` that isn't in this node's chat
- 400 missing `turnId`

### `PUT …/nodes/:nodeId/judge-config` → `PublicNode`

Body: a bare `JudgeConfig` — `{ "model": AgentModel, "effort": Effort|null }`
(**not** wrapped in another object). Haiku rejects `output_config.effort`,
so the server normalizes `effort` to `null` for it rather than 400ing: the
returned node is the authority on what actually stuck.

- 404 unknown node
- 400 a body that isn't a valid `JudgeConfig`

---

## Agent config

`AgentModel` = `claude-sonnet-5` \| `claude-fable-5` \| `claude-opus-4-8` \|
`claude-haiku-4-5`. Display labels (`sonnet`/`fable`/`opus`/`haiku`) live in
`AgentModel.label`, mirroring `MODEL_LABELS` in `apps/web/lib/models.ts`.

`Effort` = `low` \| `medium` \| `high` \| `max`, **nullable** on both configs
(null for models that don't accept it — `NO_EFFORT_MODELS`, currently just
haiku, exposed as `AgentModel.acceptsEffort`).

Defaults, mirrored as `JudgeConfig.default` / `ArchitectConfig.default`:

| config | model | effort |
|---|---|---|
| judge | `claude-sonnet-5` | `high` |
| architect | `claude-fable-5` | `max` |

`MODEL_PRICING` (USD per million tokens: input, output, cache read, cache
write) is mirrored as `AgentModel.pricing`. It is display-only — every
`costUsd` on the wire is computed server-side.

---

## Judge stream

`POST /api/courses/:courseId/nodes/:nodeId/messages`, body
`{ "content": string }` (non-empty after trimming, else 400).

The route runs **pre-flight checks first**, and those failures are ordinary
enveloped JSON:

- 400 empty `content`
- **409** a turn for this node is already in flight (one at a time)
- 404 unknown node
- 400 consolidation node (no judge chat)

Past that point the server calls `reply.hijack()` and commits to streaming.
**Every** subsequent outcome — including a failed judge call — is a frame on
a **200** `text/event-stream` response. The client therefore branches on the
response `Content-Type`, not on the status.

Frame format (`apps/server/src/sse.ts`, `routes/nodes.ts`):

```
data: {"type":"delta","text":"…"}\n\n
data: {"type":"done","data":<JudgeTurnResponse>}\n\n
data: {"type":"error","error":"…"}\n\n
```

- A frame is one or more `data:` lines terminated by a **blank line**; the
  payloads of multiple `data:` lines in one frame concatenate.
- A line starting with `:` is a comment/heartbeat (`: connected`, `: ping`
  every 25 s on the shared SSE hub) — ignore it.
- Zero or more `delta` frames arrive first. Their text is a live **prefix**
  of the judge's message: a display hint only, never the thing to persist.
- Exactly one terminal frame follows: `done` (the turns were committed) or
  `error` (nothing was committed).
- A stream that ends with **no** terminal frame (server restart, dropped
  socket) means nothing was committed either — re-sending the identical
  message cannot duplicate a turn. Swift reports this as
  `SocratError.retryable`.
- A frame whose JSON doesn't parse is skipped, not fatal.

`JudgeTurnResponse`: `turns` (`ChatTurn[]` — exactly the user turn and the
judge turn just committed), `node` (`PublicNode`, post-transition), `activeId`
(string — the judge turn's id, the chat's new head).

Side effects the client should expect after a `done`:
- `verdict == "correct"` → the node is now `solved`, a summary is generated
  in the background, and a climb-back-up check may re-pose a parent problem.
- `verdict == "decompose"` → a decompose job was enqueued automatically
  (unless one was already pending), so `decompositionPending` will be true
  on the next `GET …/nodes/:nodeId`.
- otherwise an `unvisited` node becomes `in_progress`.

Swift surface: `APIClient.sendMessage(baseURL:courseId:nodeId:content:)`
returns `AsyncThrowingStream<JudgeStreamEvent, Error>` yielding
`.delta(String)` / `.done(JudgeTurnResponse)` and throwing on an `error`
frame or a truncated stream. The frame decoder is `JudgeStreamParser`,
kept separate so tests can drive it across arbitrary chunk boundaries.

**Timeouts**: the streaming session deliberately does not use the 5 s
request/resource budget the rest of the client runs on — a judge turn takes
as long as the model takes. It uses a 60 s *idle* budget between chunks and a
600 s resource backstop. The upload session (course creation) uses a 60 s
resource budget.

---

## Not consumed by the iOS app

`GET /api/events` (the SSE hub broadcasting `course.ready`,
`course.rejected`, `course.failed`, `course.cancelled`, `node.decomposed`,
`job.progress`) exists for the web client. The phone polls instead: a
long-lived SSE connection doesn't survive backgrounding, and `CourseDetail`
already carries `activeJob` with the same counters and feed.
