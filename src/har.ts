import { looksProto } from "./protobuf";
import type { NormalizedEntry } from "./types";

interface Header {
  name: string;
  value: string;
}

export function decodeContent(content: any): {
  buf: Uint8Array;
  enc: "text" | "binary";
} {
  if (!content) return { buf: new Uint8Array(0), enc: "text" };
  const text = content.text;
  if (text == null) return { buf: new Uint8Array(0), enc: "text" };
  if (content.encoding === "base64") {
    return { buf: new Uint8Array(Buffer.from(text, "base64")), enc: "binary" };
  }
  return { buf: new Uint8Array(Buffer.from(String(text), "utf8")), enc: "text" };
}

export function classifyKind(mime: string | undefined, buf: Uint8Array): string {
  if (!buf || buf.length === 0) return "empty";
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return "gzip";
  if (buf.length >= 5 && buf[0] === 0) {
    const len = (buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4];
    if (len === buf.length - 5) return "grpc";
  }
  const m = (mime || "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.includes("json")) return "json";
  if (
    m.includes("protobuf") ||
    m.includes("grpc") ||
    m === "application/octet-stream" ||
    m === "application/binary"
  ) {
    return looksProto(buf) ? "protobuf" : "binary";
  }
  if (m.startsWith("text/")) return "text";
  if (looksProto(buf)) return "protobuf";
  const scan = Math.min(buf.length, 256);
  let printable = 0;
  for (let i = 0; i < scan; i++) {
    const b = buf[i];
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) printable++;
  }
  if (printable / scan >= 0.9) return "text";
  return "binary";
}

// HAR 1.2 startedDateTime: YYYY-MM-DDThh:mm:ss.sTZD, where TZD is Z or ±hh:mm.
const STARTED_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parse a HAR startedDateTime into microseconds since 1970-01-01T00:00:00Z.
 * Keeps up to six fraction digits. Returns null for a missing or invalid value.
 */
export function parseStartedUs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = STARTED_RE.exec(value);
  if (!m) return null;
  const [, ys, mos, ds, hs, mis, ss, frac, tz] = m;
  const y = Number(ys);
  const mo = Number(mos);
  const d = Number(ds);
  const h = Number(hs);
  const mi = Number(mis);
  const s = Number(ss);
  if (h > 23 || mi > 59 || s > 59) return null;

  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(ms);
  // Date.UTC rolls over invalid dates such as 2026-02-31. Refuse them.
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  ) {
    return null;
  }

  let offsetMin = 0;
  if (tz !== "Z") {
    const oh = Number(tz.slice(1, 3));
    const om = Number(tz.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMin = (oh * 60 + om) * (tz[0] === "-" ? -1 : 1);
  }

  const fracUs = frac ? Number(frac.slice(0, 6).padEnd(6, "0")) : 0;
  return (ms - offsetMin * 60_000) * 1000 + fracUs;
}

function asHeaders(arr: any): Header[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((h) => h && typeof h.name === "string")
    .map((h) => ({ name: h.name, value: String(h.value ?? "") }));
}

export function normalizeEntry(raw: any, seq: number): NormalizedEntry {
  const request = raw.request ?? {};
  const response = raw.response ?? {};
  const url: string = request.url ?? "";

  let scheme: string | null = null;
  let host: string | null = null;
  let path: string | null = null;
  try {
    const u = new URL(url);
    scheme = u.protocol.replace(/:$/, "");
    host = u.host;
    path = u.pathname + u.search;
  } catch {
    /* leave nulls */
  }

  const reqDecoded = decodeContent(request.postData);
  const respDecoded = decodeContent(response.content);

  const respMime: string | null = response.content?.mimeType ?? null;
  const reqMime: string | null = request.postData?.mimeType ?? null;

  return {
    seq,
    method: request.method ?? null,
    scheme,
    host,
    path,
    url: url || null,
    status: typeof response.status === "number" ? response.status : null,
    status_text: response.statusText ?? null,
    started: typeof raw.startedDateTime === "string" ? raw.startedDateTime : null,
    started_us: parseStartedUs(raw.startedDateTime),
    req_mime: reqMime,
    resp_mime: respMime,
    req_size: reqDecoded.buf.length,
    resp_size: respDecoded.buf.length,
    resp_kind: classifyKind(respMime ?? undefined, respDecoded.buf),
    req_headers: asHeaders(request.headers),
    resp_headers: asHeaders(response.headers),
    req_body: reqDecoded.buf,
    resp_body: respDecoded.buf,
    req_body_enc: reqDecoded.enc,
    resp_body_enc: respDecoded.enc,
  };
}

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export function toCurl(
  url: string,
  method: string | null,
  headers: Header[],
  body: Uint8Array,
  bodyEnc: "text" | "binary"
): string {
  const lines: string[] = [];
  const m = (method ?? "GET").toUpperCase();
  lines.push(`curl -X ${m} ${shellQuote(url)}`);
  for (const h of headers) {
    if (h.name.startsWith(":")) continue; // skip HTTP/2 pseudo-headers
    lines.push(`  -H ${shellQuote(`${h.name}: ${h.value}`)}`);
  }
  if (body.length > 0) {
    if (bodyEnc === "text") {
      lines.push(`  --data ${shellQuote(Buffer.from(body).toString("utf8"))}`);
    } else {
      lines.push(`  # binary request body: ${body.length} bytes (omitted; read it with har_get or har_decode_body)`);
    }
  }
  return lines.join(" \\\n");
}
