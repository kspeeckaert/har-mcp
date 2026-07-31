import path from "node:path";
import os from "node:os";

export interface Config {
  dbPath: string;
  previewBytes: number;
  decodeMaxDepth: number;
  filterLimit: number;
}

function intEnv(v: string | undefined, dflt: number): number {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : dflt;
}

// No fixed HAR directory: tools accept arbitrary .har paths (or registered names).
// The DB is a single shared, rebuildable index cache.
export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  const env = process.env;
  let dbPath = env.HAR_DB_PATH ?? "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") {
      dbPath = argv[++i] ?? dbPath;
    } else if (a === "--preview-bytes") {
      process.env.HAR_PREVIEW_BYTES = argv[++i] ?? "";
    }
  }

  if (!dbPath) {
    dbPath = path.join(os.tmpdir(), "har-mcp", "index.db");
  }

  return {
    dbPath: path.resolve(dbPath),
    previewBytes: intEnv(env.HAR_PREVIEW_BYTES, 8192),
    decodeMaxDepth: intEnv(env.HAR_DECODE_MAX_DEPTH, 12),
    filterLimit: intEnv(env.HAR_FILTER_LIMIT, 100),
  };
}
