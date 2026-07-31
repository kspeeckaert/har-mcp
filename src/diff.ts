import { toHex } from "./protobuf";
import type { DecodedField, WireValue } from "./types";

function scalarRepr(v: WireValue): string | null {
  switch (v.type) {
    case "varint":
      return v.value.toString();
    case "string":
      return `"${v.value}"`;
    case "bytes":
      return `[${v.size}B] ${v.hex}`;
    case "fixed32":
      return `fixed32 ${toHex(v.bytes)}`;
    case "fixed64":
      return `fixed64 ${toHex(v.bytes)}`;
    default:
      return null;
  }
}

export function flatten(fields: DecodedField[], prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of fields) {
    const p = prefix ? `${prefix}.${f.field}` : `${f.field}`;
    if (f.value.type === "message") {
      const sub = flatten(f.value.fields, p);
      for (const [k, v] of sub) out.set(k, v);
    } else {
      const s = scalarRepr(f.value);
      if (s !== null) {
        let key = p;
        let i = 1;
        while (out.has(key)) key = `${p}[${i++}]`;
        out.set(key, s);
      }
    }
  }
  return out;
}

export interface DiffLine {
  kind: "added" | "removed" | "changed";
  path: string;
  a?: string;
  b?: string;
}

export function diffFields(a: DecodedField[], b: DecodedField[]): DiffLine[] {
  const ma = flatten(a);
  const mb = flatten(b);
  const lines: DiffLine[] = [];
  for (const [k, va] of ma) {
    if (!mb.has(k)) lines.push({ kind: "removed", path: k, a: va });
    else if (mb.get(k) !== va) lines.push({ kind: "changed", path: k, a: va, b: mb.get(k) });
  }
  for (const [k, vb] of mb) {
    if (!ma.has(k)) lines.push({ kind: "added", path: k, b: vb });
  }
  lines.sort((x, y) => x.path.localeCompare(y.path, undefined, { numeric: true }));
  return lines;
}

export function renderDiff(lines: DiffLine[]): string {
  if (lines.length === 0) return "(no differences)";
  return lines
    .map((l) =>
      l.kind === "added"
        ? `+ ${l.path} = ${l.b}`
        : l.kind === "removed"
          ? `- ${l.path} = ${l.a}`
          : `~ ${l.path}: ${l.a} -> ${l.b}`
    )
    .join("\n");
}
