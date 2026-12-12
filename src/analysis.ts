// Pure helpers for the analysis tools: path templates, endpoint grouping and JSON body shape.

const NUMBER_RE = /^\d+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Hexadecimal strings of 16 or more characters, such as object IDs and hashes. */
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;

/** True when a path segment is an identifier: a number, a UUID or a long hexadecimal string. */
export function isIdSegment(segment: string): boolean {
  return NUMBER_RE.test(segment) || UUID_RE.test(segment) || LONG_HEX_RE.test(segment);
}

/** Path without the query string, with identifier segments replaced by `{id}`. */
export function templatePath(pathWithQuery: string | null): string {
  if (!pathWithQuery) return "";
  const pathname = pathWithQuery.split("?")[0];
  return pathname
    .split("/")
    .map((s) => (s && isIdSegment(s) ? "{id}" : s))
    .join("/");
}

export interface EndpointRow {
  id: number;
  method: string | null;
  host: string | null;
  path: string | null;
  status: number | null;
}

export interface Endpoint {
  method: string;
  host: string;
  path: string;
  count: number;
  statuses: Record<string, number>;
  /** ID of the first entry for this endpoint, for har_get. */
  firstId: number;
}

/** Group entries by method, host and path template. Sorted by count, then host and path. */
export function groupEndpoints(rows: EndpointRow[]): Endpoint[] {
  const map = new Map<string, Endpoint>();
  for (const r of rows) {
    const method = r.method ?? "";
    const host = r.host ?? "";
    const path = templatePath(r.path);
    const key = `${method} ${host} ${path}`;
    let ep = map.get(key);
    if (!ep) {
      ep = { method, host, path, count: 0, statuses: {}, firstId: r.id };
      map.set(key, ep);
    }
    ep.count++;
    const st = r.status === null ? "none" : String(r.status);
    ep.statuses[st] = (ep.statuses[st] ?? 0) + 1;
    if (r.id < ep.firstId) ep.firstId = r.id;
  }
  return [...map.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.host.localeCompare(b.host) ||
      a.path.localeCompare(b.path) ||
      a.method.localeCompare(b.method)
  );
}

export interface ShapeOptions {
  maxDepth: number;
  maxKeys: number;
}

export type Shape = string | { [key: string]: Shape } | { array: number; item?: Shape };

/**
 * The structure of a JSON value: key names and value types, not values.
 * Objects keep the first maxKeys keys. Arrays show their length and the shape of the first item.
 */
export function jsonShape(value: unknown, opts: ShapeOptions, depth = 0): Shape {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (depth >= opts.maxDepth) return `array(${value.length})`;
    if (value.length === 0) return { array: 0 };
    return { array: value.length, item: jsonShape(value[0], opts, depth + 1) };
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as object);
    if (depth >= opts.maxDepth) return `object(${keys.length} keys)`;
    const out: { [key: string]: Shape } = {};
    for (const k of keys.slice(0, opts.maxKeys)) {
      out[k] = jsonShape((value as Record<string, unknown>)[k], opts, depth + 1);
    }
    if (keys.length > opts.maxKeys) out["…"] = `${keys.length - opts.maxKeys} more keys`;
    return out;
  }
  return typeof value;
}
