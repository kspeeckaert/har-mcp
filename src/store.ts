import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { pipeline } from "node:stream";
import { parserStream } from "stream-json";
import { pick } from "stream-json/filters/pick.js";
import { streamValues } from "stream-json/streamers/stream-values.js";
import { groupEndpoints, type Endpoint, type EndpointRow } from "./analysis";
import type { Config } from "./config";
import { normalizeEntry } from "./har";
import type { BodyRecord, EntryRow, EntrySummary } from "./types";

const SCHEMA = `
CREATE TABLE entries (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id INTEGER,
  seq INTEGER NOT NULL,
  method TEXT,
  scheme TEXT,
  host TEXT,
  path TEXT,
  url TEXT,
  status INTEGER,
  status_text TEXT,
  started TEXT,
  started_us INTEGER,
  req_mime TEXT,
  resp_mime TEXT,
  req_size INTEGER,
  resp_size INTEGER,
  resp_kind TEXT
);
CREATE INDEX idx_entries_host ON entries(host);
CREATE INDEX idx_entries_method ON entries(method);
CREATE INDEX idx_entries_status ON entries(status);
CREATE UNIQUE INDEX idx_entries_id ON entries(id);
CREATE INDEX idx_entries_kind ON entries(resp_kind);
CREATE TABLE bodies (
  entry_rowid INTEGER PRIMARY KEY REFERENCES entries(rowid) ON DELETE CASCADE,
  req_headers TEXT,
  resp_headers TEXT,
  req_body BLOB,
  resp_body BLOB,
  req_body_enc TEXT,
  resp_body_enc TEXT
);
`;

/** Bytes that har_open reads to test that the file starts like a HAR file. */
const HEADER_BYTES = 4096;
/** After an optional byte order mark: `{"log":{`, with any white space between tokens. */
const HAR_START_RE = /^﻿?\s*\{\s*"log"\s*:\s*\{/;

export interface FilterParams {
  host?: string;
  method?: string;
  mime?: string;
  status?: number;
  kind?: string;
  keyword?: string;
  limit?: number;
  offset?: number;
}

export type LoadStatus = "creating" | "ready" | "error";

export interface Summary {
  entryCount: number;
  firstStarted: string | null;
  lastStarted: string | null;
  spanMs: number | null;
  hostCount: number;
  hosts: Array<{ host: string | null; count: number }>;
  methods: Record<string, number>;
  statusClasses: Record<string, number>;
  bodyKinds: Record<string, number>;
}

export interface HarStatus {
  handle: string;
  path: string;
  status: LoadStatus;
  error?: string;
  sizeBytes: number;
  entryCount: number;
  entriesWithoutTime: number;
  incompleteEntries: number;
  indexMs: number | null;
}

/** A query on a file whose index is still being built. */
export class IndexingError extends Error {
  constructor() {
    super("The index is still being created. Call har_status until the status is ready.");
    this.name = "IndexingError";
  }
}

export class UnknownHandleError extends Error {
  constructor() {
    super(
      "Unknown handle. The server restarted or the handle was closed. Open the file again with har_open."
    );
    this.name = "UnknownHandleError";
  }
}

/** Values from the log object that stage 2 of the guards tests. */
interface LogMeta {
  version: unknown;
  versionSeen: boolean;
  creatorIsObject: boolean;
  creatorName: string | null;
  creatorVersion: string | null;
  entriesToken: string | null;
}

function isValueToken(name: string): boolean {
  return name === "startObject" || name === "startArray" || name.endsWith("Value");
}

function checkVersion(meta: LogMeta): string | null {
  if (!meta.versionSeen) return "log.version is missing.";
  if (meta.version !== "1.2") {
    return `Unsupported HAR version ${JSON.stringify(meta.version)}. Only version "1.2" is supported.`;
  }
  return null;
}

function checkLog(meta: LogMeta): string | null {
  const v = checkVersion(meta);
  if (v) return v;
  if (!meta.creatorIsObject || meta.creatorName === null || meta.creatorVersion === null) {
    return "log.creator must be an object with the strings name and version.";
  }
  if (meta.entriesToken !== "startArray") return "log.entries is missing or is not an array.";
  return null;
}

/** One loaded HAR file: an in-memory SQLite database and its load state. */
export class HarDb {
  readonly db: Database;
  readonly realPath: string;
  readonly sizeBytes: number;
  readonly handles = new Set<string>();
  status: LoadStatus = "creating";
  error: string | null = null;
  entryCount = 0;
  invalidStarted = 0;
  incompleteEntries = 0;
  indexMs: number | null = null;
  private fts = false;
  private closed = false;
  /** HAR files do not change, so the endpoint list is computed once. */
  private endpointCache: Endpoint[] | null = null;

  constructor(realPath: string, sizeBytes: number) {
    this.realPath = realPath;
    this.sizeBytes = sizeBytes;
    this.db = new Database(":memory:");
    this.db.exec("PRAGMA foreign_keys=ON;");
    this.db.exec(SCHEMA);
    try {
      this.db.exec("CREATE VIRTUAL TABLE entries_fts USING fts5(url, host, path, headers);");
      this.fts = true;
    } catch {
      this.fts = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Stream the HAR file into the database. Sets status to ready or error. */
  async build(): Promise<void> {
    const start = Date.now();
    try {
      await this.load();
      this.status = "ready";
      this.indexMs = Date.now() - start;
    } catch (err) {
      this.status = "error";
      this.error = err instanceof Error ? err.message : String(err);
      this.close();
    }
  }

  private async load(): Promise<void> {
    const insertEntry = this.db.query(
      `INSERT INTO entries
        (seq, method, scheme, host, path, url, status, status_text,
         started, started_us, req_mime, resp_mime, req_size, resp_size, resp_kind)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    );
    const insertBody = this.db.query(
      `INSERT INTO bodies
        (entry_rowid, req_headers, resp_headers, req_body, resp_body, req_body_enc, resp_body_enc)
       VALUES (?,?,?,?,?,?,?)`
    );
    const insertFts = this.fts
      ? this.db.query(
          `INSERT INTO entries_fts (rowid, url, host, path, headers) VALUES (?,?,?,?,?)`
        )
      : null;

    const meta: LogMeta = {
      version: undefined,
      versionSeen: false,
      creatorIsObject: false,
      creatorName: null,
      creatorVersion: null,
      entriesToken: null,
    };

    // The filter sees each value token outside the picked entries. It records
    // the log fields that stage 2 tests, and picks each item of log.entries.
    const filter = (stack: Array<string | number | null>, chunk: { name: string; value?: unknown }) => {
      if (stack[0] !== "log") return false;
      if (stack.length === 2) {
        if (!isValueToken(chunk.name)) return false;
        if (stack[1] === "version") {
          meta.versionSeen = true;
          meta.version = chunk.name === "stringValue" ? chunk.value : `<${chunk.name}>`;
        } else if (stack[1] === "creator") {
          meta.creatorIsObject = chunk.name === "startObject";
        } else if (stack[1] === "entries") {
          meta.entriesToken = chunk.name;
        }
        return false;
      }
      if (stack.length === 3 && stack[1] === "creator" && chunk.name === "stringValue") {
        if (stack[2] === "name") meta.creatorName = String(chunk.value);
        if (stack[2] === "version") meta.creatorVersion = String(chunk.value);
        return false;
      }
      return stack.length === 3 && stack[1] === "entries" && typeof stack[2] === "number";
    };

    let seq = 0;
    this.db.exec("BEGIN");
    try {
      // pipeline (not .pipe) passes a parse error on to the last stream, so the
      // loop below throws. With .pipe, the error is unhandled and the loop hangs.
      const stream = pipeline(
        fs.createReadStream(this.realPath),
        parserStream(),
        pick.asStream({ filter }),
        streamValues.asStream(),
        () => {}
      );

      for await (const chunk of stream as AsyncIterable<{ value: any }>) {
        // Fail early when the version comes before the entries, as it does in most files.
        if (seq === 0 && meta.versionSeen) {
          const v = checkVersion(meta);
          if (v) throw new Error(v);
        }
        const raw = chunk.value;
        const e = normalizeEntry(raw, seq++);
        if (e.started_us === null) this.invalidStarted++;
        if (
          typeof raw?.request?.method !== "string" ||
          typeof raw?.request?.url !== "string" ||
          typeof raw?.response?.status !== "number"
        ) {
          this.incompleteEntries++;
        }
        const info = insertEntry.run(
          e.seq,
          e.method,
          e.scheme,
          e.host,
          e.path,
          e.url,
          e.status,
          e.status_text,
          e.started,
          e.started_us,
          e.req_mime,
          e.resp_mime,
          e.req_size,
          e.resp_size,
          e.resp_kind
        );
        const rowid = Number(info.lastInsertRowid);
        insertBody.run(
          rowid,
          JSON.stringify(e.req_headers),
          JSON.stringify(e.resp_headers),
          e.req_body,
          e.resp_body,
          e.req_body_enc,
          e.resp_body_enc
        );
        if (insertFts) {
          const headersText =
            e.req_headers.map((h) => `${h.name}: ${h.value}`).join("\n") +
            "\n" +
            e.resp_headers.map((h) => `${h.name}: ${h.value}`).join("\n");
          insertFts.run(rowid, e.url ?? "", e.host ?? "", e.path ?? "", headersText);
        }
        this.entryCount++;
      }

      const problem = checkLog(meta);
      if (problem) throw new Error(problem);

      // Entry ID: position after a sort by startedDateTime. Entries without a
      // valid time go last. Equal times keep their order in the file.
      this.db.exec(`
        UPDATE entries SET id = o.rn
        FROM (
          SELECT rowid AS r,
                 ROW_NUMBER() OVER (ORDER BY started_us IS NULL, started_us, seq) - 1 AS rn
          FROM entries
        ) AS o
        WHERE o.r = entries.rowid;
      `);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction is already gone.
      }
      throw err;
    }
  }

  filter(params: FilterParams, defaultLimit: number): EntrySummary[] {
    const where: string[] = [];
    const args: any[] = [];

    if (params.host) {
      where.push(`host LIKE ?`);
      args.push(`%${params.host}%`);
    }
    if (params.method) {
      where.push(`method = ?`);
      args.push(params.method.toUpperCase());
    }
    if (params.mime) {
      where.push(`(resp_mime LIKE ? OR req_mime LIKE ?)`);
      args.push(`%${params.mime}%`, `%${params.mime}%`);
    }
    if (params.status != null) {
      where.push(`status = ?`);
      args.push(params.status);
    }
    if (params.kind) {
      where.push(`resp_kind = ?`);
      args.push(params.kind);
    }
    if (params.keyword) {
      where.push(`(url LIKE ? OR host LIKE ? OR path LIKE ?)`);
      const kw = `%${params.keyword}%`;
      args.push(kw, kw, kw);
    }

    const sql = `
      SELECT id, seq, method, host, path, status, resp_size, resp_kind, resp_mime
      FROM entries
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY id
      LIMIT ? OFFSET ?`;
    args.push(params.limit ?? defaultLimit, params.offset ?? 0);

    const rows = this.db.query(sql).all(...args) as any[];
    return rows.map(toSummary);
  }

  getEntry(id: number): EntryRow {
    const entry = this.db.query(`SELECT * FROM entries WHERE id=?`).get(id) as
      | EntryRow
      | undefined;
    if (!entry) throw new Error(`No entry with id=${id}.`);
    return entry;
  }

  getBody(rowid: number): BodyRecord {
    const row = this.db.query(`SELECT * FROM bodies WHERE entry_rowid=?`).get(rowid) as
      | any
      | undefined;
    if (!row) {
      return {
        req_headers: null,
        resp_headers: null,
        req_body: null,
        resp_body: null,
        req_body_enc: null,
        resp_body_enc: null,
      };
    }
    return {
      req_headers: row.req_headers,
      resp_headers: row.resp_headers,
      req_body: row.req_body ? new Uint8Array(row.req_body) : null,
      resp_body: row.resp_body ? new Uint8Array(row.resp_body) : null,
      req_body_enc: row.req_body_enc,
      resp_body_enc: row.resp_body_enc,
    };
  }

  summary(hostLimit: number): Summary {
    const span = this.db
      .query(`SELECT COUNT(*) AS n, MIN(started_us) AS first, MAX(started_us) AS last FROM entries`)
      .get() as { n: number; first: number | null; last: number | null };
    const toIso = (us: number | null) =>
      us === null ? null : new Date(Math.floor(us / 1000)).toISOString();
    const counts = (sql: string): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const r of this.db.query(sql).all() as Array<{ k: string | null; n: number }>) {
        out[r.k ?? "none"] = r.n;
      }
      return out;
    };
    const hostCount = (
      this.db.query(`SELECT COUNT(DISTINCT host) AS n FROM entries`).get() as { n: number }
    ).n;
    const hosts = this.db
      .query(
        `SELECT host, COUNT(*) AS count FROM entries GROUP BY host ORDER BY count DESC, host LIMIT ?`
      )
      .all(hostLimit) as Array<{ host: string | null; count: number }>;
    return {
      entryCount: span.n,
      firstStarted: toIso(span.first),
      lastStarted: toIso(span.last),
      spanMs:
        span.first === null || span.last === null
          ? null
          : Math.round((span.last - span.first) / 1000),
      hostCount,
      hosts,
      methods: counts(`SELECT method AS k, COUNT(*) AS n FROM entries GROUP BY method ORDER BY n DESC`),
      statusClasses: counts(`
        SELECT CASE
          WHEN status IS NULL THEN 'none'
          WHEN status = 0 THEN '0'
          WHEN status BETWEEN 100 AND 199 THEN '1xx'
          WHEN status BETWEEN 200 AND 299 THEN '2xx'
          WHEN status BETWEEN 300 AND 399 THEN '3xx'
          WHEN status BETWEEN 400 AND 499 THEN '4xx'
          WHEN status BETWEEN 500 AND 599 THEN '5xx'
          ELSE 'other' END AS k,
          COUNT(*) AS n
        FROM entries GROUP BY k ORDER BY k`),
      bodyKinds: counts(
        `SELECT resp_kind AS k, COUNT(*) AS n FROM entries GROUP BY resp_kind ORDER BY n DESC`
      ),
    };
  }

  /** All endpoints: method, host and path template, with counts. */
  endpoints(): Endpoint[] {
    if (!this.endpointCache) {
      const rows = this.db
        .query(`SELECT id, method, host, path, status FROM entries ORDER BY id`)
        .all() as EndpointRow[];
      this.endpointCache = groupEndpoints(rows);
    }
    return this.endpointCache;
  }

  search(query: string, scope: "meta" | "body" | "all", limit: number): EntrySummary[] {
    const rowids = new Set<number>();

    if ((scope === "meta" || scope === "all") && this.fts) {
      const phrase = '"' + query.replace(/"/g, '""') + '"';
      const sql = `SELECT rowid FROM entries_fts WHERE entries_fts MATCH ? LIMIT ?`;
      const rows = this.db.query(sql).all(phrase, limit) as any[];
      for (const r of rows) rowids.add(Number(r.rowid));
    } else if (scope === "meta" || scope === "all") {
      const kw = `%${query}%`;
      const sql = `SELECT rowid FROM entries WHERE (url LIKE ? OR host LIKE ? OR path LIKE ?) LIMIT ?`;
      const rows = this.db.query(sql).all(kw, kw, kw, limit) as any[];
      for (const r of rows) rowids.add(Number(r.rowid));
    }

    if (scope === "body" || scope === "all") {
      const kw = `%${query}%`;
      const sql = `SELECT b.entry_rowid AS rowid FROM bodies b JOIN entries e ON e.rowid=b.entry_rowid
        WHERE e.resp_kind IN ('text','json') AND (CAST(b.resp_body AS TEXT) LIKE ? OR CAST(b.req_body AS TEXT) LIKE ?)
        LIMIT ?`;
      const rows = this.db.query(sql).all(kw, kw, limit) as any[];
      for (const r of rows) rowids.add(Number(r.rowid));
    }

    if (rowids.size === 0) return [];
    const ids = [...rowids].slice(0, limit);
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT id, seq, method, host, path, status, resp_size, resp_kind, resp_mime
         FROM entries
         WHERE rowid IN (${placeholders}) ORDER BY id`
      )
      .all(...ids) as any[];
    return rows.map(toSummary);
  }
}

function toSummary(r: any): EntrySummary {
  return {
    id: r.id,
    seq: r.seq,
    method: r.method,
    host: r.host,
    path: r.path,
    status: r.status,
    respSize: r.resp_size,
    respKind: r.resp_kind,
    respMime: r.resp_mime,
  };
}

/** Stage 1 of the guards: runs before har_open creates a handle. */
function checkFile(filePath: string): { realPath: string; sizeBytes: number } {
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }
  const st = fs.statSync(realPath);
  if (!st.isFile()) throw new Error(`Not a regular file: ${filePath}`);

  const fd = fs.openSync(realPath, "r");
  let head: string;
  try {
    const buf = Buffer.alloc(Math.min(HEADER_BYTES, st.size));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    head = buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  if (!HAR_START_RE.test(head)) {
    throw new Error(`Not a HAR file: the file does not start with a log object: ${filePath}`);
  }
  return { realPath, sizeBytes: st.size };
}

/** All loaded HAR files and the handles that point to them. */
export class Store {
  private files = new Map<string, HarDb>();
  private handles = new Map<string, HarDb>();

  constructor(private config: Config) {}

  /** Open a HAR file. Returns a new handle. Indexing runs in the background. */
  open(filePath: string): { handle: string; db: HarDb } {
    const { realPath, sizeBytes } = checkFile(filePath);
    let db = this.files.get(realPath);
    if (!db || db.status === "error") {
      db = new HarDb(realPath, sizeBytes);
      this.files.set(realPath, db);
      void db.build();
    }
    const handle = randomUUID();
    db.handles.add(handle);
    this.handles.set(handle, db);
    return { handle, db };
  }

  /** Release a handle. Frees the database when no handles remain for the file. */
  close(handle: string): { freed: boolean } {
    const db = this.lookup(handle);
    this.handles.delete(handle);
    db.handles.delete(handle);
    if (db.handles.size > 0) return { freed: false };
    if (this.files.get(db.realPath) === db) this.files.delete(db.realPath);
    db.close();
    return { freed: true };
  }

  status(handle: string): HarStatus {
    const db = this.lookup(handle);
    return {
      handle,
      path: db.realPath,
      status: db.status,
      ...(db.error ? { error: db.error } : {}),
      sizeBytes: db.sizeBytes,
      entryCount: db.entryCount,
      entriesWithoutTime: db.invalidStarted,
      incompleteEntries: db.incompleteEntries,
      indexMs: db.indexMs,
    };
  }

  /** The database for a handle, ready for queries. */
  ready(handle: string): HarDb {
    const db = this.lookup(handle);
    if (db.status === "creating") throw new IndexingError();
    if (db.status === "error") {
      throw new Error(`Indexing failed: ${db.error}. Open the file again with har_open to retry.`);
    }
    return db;
  }

  filter(handle: string, params: FilterParams): EntrySummary[] {
    return this.ready(handle).filter(params, this.config.filterLimit);
  }

  search(
    handle: string,
    query: string,
    scope: "meta" | "body" | "all",
    limit: number
  ): EntrySummary[] {
    return this.ready(handle).search(query, scope, limit);
  }

  /** Number of loaded files. For tests. */
  get fileCount(): number {
    return this.files.size;
  }

  closeAll(): void {
    for (const db of this.files.values()) db.close();
    this.files.clear();
    this.handles.clear();
  }

  private lookup(handle: string): HarDb {
    const db = this.handles.get(handle);
    if (!db) throw new UnknownHandleError();
    return db;
  }
}
