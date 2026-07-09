import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Dotenv-style loader (pluto's loadDotEnv pattern): read apps/server/.env at
 * boot and set any keys not already present in the environment. Imported for
 * its side effect — it must be the FIRST import in index.ts so
 * ANTHROPIC_API_KEY is set before any agent module is evaluated.
 */

const envPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".env",
);

let raw: string | null = null;
try {
  raw = readFileSync(envPath, "utf8");
} catch {
  // No .env file — rely on the ambient environment.
}

if (raw !== null) {
  for (const rawLine of raw.split("\n")) {
    let line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length);
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']+|["']+$/g, "");
    if (key === "" || process.env[key] !== undefined) continue;
    process.env[key] = value;
  }
}
