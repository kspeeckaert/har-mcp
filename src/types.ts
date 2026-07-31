export interface HarFileRow {
  id: number;
  path: string;
  name: string;
  size: number | null;
  mtime: number | null;
  entry_count: number;
  status: string;
  indexed_at: number | null;
}

export interface EntryRow {
  rowid: number;
  file_id: number;
  rid: number | null;
  uid: string | null;
  seq: number;
  method: string | null;
  scheme: string | null;
  host: string | null;
  path: string | null;
  url: string | null;
  status: number | null;
  status_text: string | null;
  started: string | null;
  app: string | null;
  req_mime: string | null;
  resp_mime: string | null;
  req_size: number | null;
  resp_size: number | null;
  resp_kind: string | null;
}

export interface EntrySummary {
  id: number | null;
  uid: string | null;
  file: string;
  seq: number;
  method: string | null;
  host: string | null;
  path: string | null;
  status: number | null;
  respSize: number | null;
  respKind: string | null;
  respMime: string | null;
}

export interface BodyRecord {
  req_headers: string | null;
  resp_headers: string | null;
  req_body: Uint8Array | null;
  resp_body: Uint8Array | null;
  req_body_enc: string | null;
  resp_body_enc: string | null;
}

export interface ResolvedEntry {
  entry: EntryRow;
  file: HarFileRow;
}

export type WireValue =
  | { type: "varint"; value: bigint }
  | { type: "fixed64"; bytes: Uint8Array }
  | { type: "fixed32"; bytes: Uint8Array }
  | { type: "message"; fields: DecodedField[] }
  | { type: "string"; value: string }
  | { type: "bytes"; hex: string; size: number };

export interface DecodedField {
  field: number;
  wireType: number;
  value: WireValue;
}

export interface DecodeOptions {
  maxDepth?: number;
  maxStringLen?: number;
  maxFields?: number;
}

export interface DecodedBody {
  kind: string;
  note?: string;
  fields?: DecodedField[];
  frames?: DecodedField[][];
  text: string;
}

export interface NormalizedEntry {
  rid: number | null;
  uid: string | null;
  seq: number;
  method: string | null;
  scheme: string | null;
  host: string | null;
  path: string | null;
  url: string | null;
  status: number | null;
  status_text: string | null;
  started: string | null;
  app: string | null;
  req_mime: string | null;
  resp_mime: string | null;
  req_size: number;
  resp_size: number;
  resp_kind: string;
  req_headers: Array<{ name: string; value: string }>;
  resp_headers: Array<{ name: string; value: string }>;
  req_body: Uint8Array;
  resp_body: Uint8Array;
  req_body_enc: "text" | "binary";
  resp_body_enc: "text" | "binary";
}
