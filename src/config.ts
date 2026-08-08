import path from "node:path";

export interface Config {
  previewBytes: number;
  decodeMaxDepth: number;
  filterLimit: number;
}

function intEnv(v: string | undefined, dflt: number): number {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : dflt;
}

export function getHarDbPath(harPath: string): string {
  return `${path.resolve(harPath)}.db`;
}

export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  const env = process.env;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--preview-bytes") {
      process.env.HAR_PREVIEW_BYTES = argv[++i] ?? "";
    }
  }

  return {
    previewBytes: intEnv(env.HAR_PREVIEW_BYTES, 8192),
    decodeMaxDepth: intEnv(env.HAR_DECODE_MAX_DEPTH, 12),
    filterLimit: intEnv(env.HAR_FILTER_LIMIT, 100),
  };
}
