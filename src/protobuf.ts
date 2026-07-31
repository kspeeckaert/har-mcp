import { gunzipSync } from "node:zlib";
import type { DecodedBody, DecodedField, DecodeOptions, WireValue } from "./types";

const DEFAULTS = { maxDepth: 12, maxStringLen: 4096, maxFields: 8192 };

class Reader {
  pos = 0;
  constructor(public buf: Uint8Array) {}
  get eof(): boolean {
    return this.pos >= this.buf.length;
  }
  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error("varint overrun");
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      if (shift > 70n) throw new Error("varint too long");
    }
    return result;
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error("bytes overrun");
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

export function toHex(buf: Uint8Array): string {
  let s = "";
  for (let i = 0; i < buf.length; i++) s += buf[i].toString(16).padStart(2, "0");
  return s;
}

function normOpts(opts?: DecodeOptions) {
  return { ...DEFAULTS, ...(opts ?? {}) };
}

// A length-delimited value is treated as a string when it is valid UTF-8 with no
// "hard" control characters (tab/newline/CR are allowed). Nested protobuf messages
// almost always contain tag/length bytes that are hard control chars or break UTF-8,
// so this cleanly separates text from sub-messages in the schema-less case.
function tryString(buf: Uint8Array, maxLen: number): string | null {
  if (buf.length === 0) return "";
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
  if (s.length === 0) return null;
  const scan = s.length > 1024 ? s.slice(0, 1024) : s;
  for (const ch of scan) {
    const c = ch.codePointAt(0) ?? 0;
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0x7f) return null;
  }
  return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
}

// Strict: returns fields only if the whole buffer parses as a valid message.
function tryMessage(
  buf: Uint8Array,
  o: Required<DecodeOptions>,
  depth: number
): DecodedField[] | null {
  try {
    const r = new Reader(buf);
    const fields: DecodedField[] = [];
    while (!r.eof) {
      if (fields.length >= o.maxFields) return null;
      const tag = r.varint();
      const field = Number(tag >> 3n);
      const wt = Number(tag & 7n);
      if (field <= 0 || field > 536870911) return null;
      let value: WireValue;
      if (wt === 0) {
        value = { type: "varint", value: r.varint() };
      } else if (wt === 1) {
        value = { type: "fixed64", bytes: r.take(8) };
      } else if (wt === 5) {
        value = { type: "fixed32", bytes: r.take(4) };
      } else if (wt === 2) {
        const len = Number(r.varint());
        const sub = r.take(len);
        value = decodeLD(sub, o, depth);
      } else {
        return null;
      }
      fields.push({ field, wireType: wt, value });
    }
    return fields.length > 0 ? fields : null;
  } catch {
    return null;
  }
}

function isMessage(buf: Uint8Array, o: Required<DecodeOptions>, depth: number): boolean {
  if (buf.length < 2) return false;
  return tryMessage(buf, o, depth) !== null;
}

function decodeLD(buf: Uint8Array, o: Required<DecodeOptions>, depth: number): WireValue {
  if (buf.length === 0) return { type: "bytes", hex: "", size: 0 };
  // Prefer a clean UTF-8 string; nested messages contain control bytes that fail tryString.
  const s = tryString(buf, o.maxStringLen);
  if (s !== null) return { type: "string", value: s };
  if (depth + 1 < o.maxDepth && isMessage(buf, o, depth + 1)) {
    return { type: "message", fields: tryMessage(buf, o, depth + 1) ?? [] };
  }
  return {
    type: "bytes",
    hex: toHex(buf.subarray(0, Math.min(buf.length, 256))),
    size: buf.length,
  };
}

// Lenient: parse as far as possible, stop cleanly on first malformed field.
export function decodeMessage(
  buf: Uint8Array,
  opts?: DecodeOptions,
  depth = 0
): DecodedField[] {
  const o = normOpts(opts);
  const fields: DecodedField[] = [];
  const r = new Reader(buf);
  while (!r.eof) {
    if (fields.length >= o.maxFields) break;
    let tag: bigint;
    try {
      tag = r.varint();
    } catch {
      break;
    }
    const field = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (field <= 0 || field > 536870911) break;
    let value: WireValue;
    try {
      if (wt === 0) value = { type: "varint", value: r.varint() };
      else if (wt === 1) value = { type: "fixed64", bytes: r.take(8) };
      else if (wt === 5) value = { type: "fixed32", bytes: r.take(4) };
      else if (wt === 2) value = decodeLD(r.take(Number(r.varint())), o, depth);
      else break;
    } catch {
      break;
    }
    fields.push({ field, wireType: wt, value });
  }
  return fields;
}

function isGrpcFrame(buf: Uint8Array): boolean {
  if (buf.length < 5 || buf[0] !== 0) return false;
  const len = (buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4];
  return len === buf.length - 5;
}

function splitGrpcFrames(buf: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let pos = 0;
  while (pos + 5 <= buf.length) {
    const len = (buf[pos + 1] << 24) | (buf[pos + 2] << 16) | (buf[pos + 3] << 8) | buf[pos + 4];
    if (len < 0 || pos + 5 + len > buf.length) break;
    frames.push(buf.subarray(pos + 5, pos + 5 + len));
    pos += 5 + len;
  }
  if (frames.length === 0) frames.push(buf);
  return frames;
}

export function looksProto(buf: Uint8Array): boolean {
  if (buf.length < 2) return false;
  const wt = buf[0] & 7;
  const field = buf[0] >> 3;
  return (wt === 0 || wt === 1 || wt === 2 || wt === 5) && field >= 1;
}

export function renderFields(fields: DecodedField[], indent = 0): string {
  const pad = "  ".repeat(indent);
  const lines: string[] = [];
  for (const f of fields) {
    const v = f.value;
    if (v.type === "message") {
      lines.push(`${pad}${f.field} {`);
      lines.push(renderFields(v.fields, indent + 1));
      lines.push(`${pad}}`);
    } else if (v.type === "varint") {
      lines.push(`${pad}${f.field}: ${v.value.toString()}`);
    } else if (v.type === "string") {
      lines.push(`${pad}${f.field}: "${v.value}"`);
    } else if (v.type === "bytes") {
      lines.push(`${pad}${f.field}: [${v.size}B] ${v.hex}`);
    } else if (v.type === "fixed32") {
      lines.push(`${pad}${f.field}: fixed32 ${toHex(v.bytes)}`);
    } else if (v.type === "fixed64") {
      lines.push(`${pad}${f.field}: fixed64 ${toHex(v.bytes)}`);
    }
  }
  return lines.join("\n");
}

// Navigate a dotted field-number path (e.g. "1.11") into a decoded tree.
export function selectPath(
  fields: DecodedField[],
  path: string
): DecodedField[] | WireValue | null {
  const segs = path.split(".").filter(Boolean).map((s) => parseInt(s, 10));
  let current: DecodedField[] = fields;
  let result: DecodedField[] | WireValue | null = current;
  for (let i = 0; i < segs.length; i++) {
    const n = segs[i];
    const match = current.find((f) => f.field === n);
    if (!match) return null;
    if (i === segs.length - 1) {
      result = match.value;
    } else {
      if (match.value.type !== "message") return null;
      current = match.value.fields;
      result = current;
    }
  }
  return result;
}

export function decodeBodyForDisplay(
  buf: Uint8Array,
  kind: string,
  opts?: DecodeOptions
): DecodedBody {
  const o = normOpts(opts);
  if (!buf || buf.length === 0) {
    return { kind: "empty", text: "(empty body)" };
  }

  let data = buf;
  let note: string | undefined;

  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    try {
      data = gunzipSync(data);
      note = "gzip decompressed";
    } catch {
      /* keep raw */
    }
  }

  if (kind === "grpc" || isGrpcFrame(data)) {
    const frames = splitGrpcFrames(data).map((f) => decodeMessage(f, o, 0));
    const text = frames
      .map((f, i) => `--- gRPC frame ${i} ---\n${renderFields(f, 0)}`)
      .join("\n");
    return { kind: "grpc", note, frames, text };
  }

  if (kind === "protobuf" || kind === "binary" || looksProto(data)) {
    const fields = decodeMessage(data, o, 0);
    if (fields.length > 0) {
      return { kind: "protobuf", note, fields, text: renderFields(fields, 0) };
    }
  }

  // Fallback: treat as text if printable, else hex preview.
  const s = tryString(data, o.maxStringLen);
  if (s !== null) {
    return { kind: kind === "json" ? "json" : "text", note, text: s };
  }
  return {
    kind: "binary",
    note,
    text: `[${data.length}B binary] ${toHex(data.subarray(0, Math.min(data.length, 256)))}`,
  };
}
