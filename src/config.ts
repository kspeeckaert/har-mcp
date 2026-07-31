import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

export interface Config {
  harDir: string;
  dbPath: string;
  previewBytes: number;
  decodeMaxDepth: number;
  filterLimit: number;
}

function intEnv(v: string | undefined, dflt: number): number {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : dflt;
}

export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  const env = process.env;
  let harDir = env.HAR_DIR ?? "";
  let dbPath = env.HAR_DB_PATH ?? "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir" || a === "-d") {
      harDir = argv[++i] ?? harDir;
    } else if (a === "--db") {
      dbPath = argv[++i] ?? dbPath;
    } else if (a === "--preview-bytes") {
      // handled via env-style override below
      process.env.HAR_PREVIEW_BYTES = argv[++i] ?? "";
    } else if (!a.startsWith("-") && !harDir) {
      harDir = a;
    }
  }

  if (!harDir) harDir = process.cwd();
  harDir = path.resolve(harDir);

  if (!dbPath) {
    const hash = crypto.createHash("sha1").update(harDir).digest("hex").slice(0, 8);
    dbPath = path.join(os.tmpdir(), `har-mcp-${hash}.db`);
  }

  return {
    harDir,
    dbPath: path.resolve(dbPath),
    previewBytes: intEnv(env.HAR_PREVIEW_BYTES, 8192),
    decodeMaxDepth: intEnv(env.HAR_DECODE_MAX_DEPTH, 12),
    filterLimit: intEnv(env.HAR_FILTER_LIMIT, 100),
  };
}
