export interface Config {
  previewBytes: number;
  decodeMaxDepth: number;
  filterLimit: number;
  /** Lower-case names of the headers whose values are masked unless reveal is true. */
  redactHeaders: Set<string>;
  /** Format of the list tools (har_filter, har_search, har_endpoints). */
  outputFormat: OutputFormat;
}

export type OutputFormat = "json" | "gcf";

/** "json" (default) or "gcf". An unknown value gives a warning on stderr and "json". */
function outputFormatEnv(v: string | undefined): OutputFormat {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "" || s === "json") return "json";
  if (s === "gcf") return "gcf";
  console.error(`har-mcp: unknown HAR_OUTPUT_FORMAT "${v}", using "json".`);
  return "json";
}

export const DEFAULT_REDACT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
];

function intEnv(v: string | undefined, dflt: number): number {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : dflt;
}

/** Comma-separated header names. An unset variable gives the defaults. An empty value masks nothing. */
function headerListEnv(v: string | undefined, dflt: string[]): Set<string> {
  if (v === undefined) return new Set(dflt);
  return new Set(
    v
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0)
  );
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
    redactHeaders: headerListEnv(env.HAR_REDACT_HEADERS, DEFAULT_REDACT_HEADERS),
    outputFormat: outputFormatEnv(env.HAR_OUTPUT_FORMAT),
  };
}
