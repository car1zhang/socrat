import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

/**
 * SQLite bootstrap: opens data/socrat.db, sets pragmas, and applies
 * user_version-gated schema migrations. Only courseStore.ts may import the
 * handle — every other module goes through the store facade.
 *
 * Schema stays Postgres-portable by policy (spec D6): TEXT ids, ISO-8601 TEXT
 * timestamps, usage as five numeric columns instead of JSON, and no
 * SQLite-only functions outside this bootstrap file.
 */

export const DATA_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
);

const DB_PATH = path.join(DATA_DIR, "socrat.db");

/** Shared columns for a nullable Usage value (all five null ⇔ usage null). */
const USAGE_COLUMNS = `
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_creation_tokens INTEGER,
  cache_read_tokens INTEGER,
  cost_usd REAL
`;

const SCHEMA_V1 = `
CREATE TABLE courses (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  status TEXT NOT NULL,
  rejection_reason TEXT,
  overview TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Course.reference[] — array order preserved via position.
CREATE TABLE reference_items (
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER,
  stored_as TEXT,
  position INTEGER NOT NULL,
  PRIMARY KEY (course_id, id)
);

CREATE TABLE nodes (
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  problem TEXT NOT NULL,
  solution TEXT NOT NULL,
  status TEXT NOT NULL,
  recommended_order INTEGER,
  judge_config TEXT,          -- JSON JudgeConfig, or NULL for default
  diagrams TEXT NOT NULL,     -- JSON Diagram[]
  inserted_by TEXT,
  decomposition_state TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (course_id, id)
);

-- Course.edges[] — array order preserved via position.
CREATE TABLE edges (
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (course_id, from_id, to_id)
);

-- One row per node chat, created lazily on first write.
CREATE TABLE chats (
  course_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  active_id TEXT,
  PRIMARY KEY (course_id, node_id),
  FOREIGN KEY (course_id, node_id)
    REFERENCES nodes(course_id, id) ON DELETE CASCADE
);

-- ChatTree.turns[] — array order preserved via position.
CREATE TABLE chat_turns (
  course_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  verdict TEXT,
  diagrams TEXT NOT NULL,     -- JSON string[]
  citations TEXT NOT NULL,    -- JSON Citation[]
  ${USAGE_COLUMNS},
  model TEXT,
  created_at TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (course_id, node_id, id),
  FOREIGN KEY (course_id, node_id)
    REFERENCES chats(course_id, node_id) ON DELETE CASCADE
);

CREATE TABLE summaries (
  course_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (course_id, node_id),
  FOREIGN KEY (course_id, node_id)
    REFERENCES nodes(course_id, id) ON DELETE CASCADE
);

-- No FK to courses: job records survive course deletion until the delete
-- route prunes them, matching the old jobs.json semantics. seq preserves
-- the append order of the old global array.
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  course_id TEXT NOT NULL,
  node_id TEXT,
  error TEXT,
  ${USAGE_COLUMNS},
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX idx_chat_turns_chat ON chat_turns(course_id, node_id);
CREATE INDEX idx_nodes_course ON nodes(course_id);
CREATE INDEX idx_jobs_course ON jobs(course_id);
`;

// Course-wide architect model/effort override; NULL = default.
const SCHEMA_V2 = `
ALTER TABLE courses ADD COLUMN architect_config TEXT;
`;

/** Ordered migrations; user_version tracks how many have been applied. */
const MIGRATIONS: string[] = [SCHEMA_V1, SCHEMA_V2];

function open(): Database.Database {
  mkdirSync(DATA_DIR, { recursive: true });
  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  const version = db.pragma("user_version", { simple: true }) as number;
  if (version < MIGRATIONS.length) {
    const migrate = db.transaction(() => {
      for (const step of MIGRATIONS.slice(version)) {
        db.exec(step);
      }
      db.pragma(`user_version = ${MIGRATIONS.length}`);
    });
    migrate();
  }
  console.log(
    `sqlite: ${DB_PATH} (schema v${MIGRATIONS.length}, journal ${db.pragma("journal_mode", { simple: true })})`,
  );
  return db;
}

export const db = open();
