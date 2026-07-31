import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { parserStream } from "stream-json";
import { pick } from "stream-json/filters/pick.js";
import { streamValues } from "stream-json/streamers/stream-values.js";
import type { Config } from "./config";
import { normalizeEntry } from "./har";
import type {
  BodyRecord,
  EntryRow,
  EntrySummary,
  HarFileRow,
  ResolvedEntry,
} from "./types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  size INTEGER,
  mtime INTEGER,
  entry_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  indexed_at INTEGER
);
CREATE TABLE IF NOT EXISTS entries (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  rid INTEGER,
  uid TEXT,
  seq INTEGER,
  method TEXT,
  scheme TEXT,
  host TEXT,
  path TEXT,
  url TEXT,
  status INTEGER,
  status_text TEXT,
  started TEXT,
  app TEXT,
  req_mime TEXT,
  resp_mime TEXT,
  req_size INTEGER,
  resp_size INTEGER,
  resp_kind TEXT,
  UNIQUE(file_id, rid)
);
CREATE INDEX IF NOT EXISTS idx_entries_host ON entries(host);
CREATE INDEX IF NOT EXISTS idx_entries_method ON entries(method);
CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);
CREATE INDEX IF NOT EXISTS idx_entries_rid ON entries(rid);
CREATE INDEX IF NOT EXISTS idx_entries_kind ON entries(resp_kind);
CREATE TABLE IF NOT EXISTS bodies (
  entry_rowid INTEGER PRIMARY KEY REFERENCES entries(rowid) ON DELETE CASCADE,
  req_headers TEXT,
  resp_headers TEXT,
  req_body BLOB,
  resp_body BLOB,
  req_body_enc TEXT,
  resp_body_enc TEXT
);
`;

export interface FilterParams {
  file?: string;
  host?: string;
  method?: string;
  mime?: string;
  status?: number;
  kind?: string;
  keyword?: string;
  limit?: number;
  offset?: number;
}

export interface IndexResult {
  name: string;
  path: string;
  entries: number;
  ms: number;
  status: string;
}

export class Store {
  private db: Database;
  private fts = false;
  constructor(private config: Config) {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
    this.db = new Database(config.dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA foreign_keys=ON;");
    this.db.exec(SCHEMA);
    try {
      this.db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(url, host, path, headers);"
      );
      this.fts = true;
    } catch {
      this.fts = false;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- registration / resolution ----

  listFiles(): HarFileRow[] {
    return this.db.query(`SELECT * FROM files ORDER BY name`).all() as HarFileRow[];
  }

  private findRegistered(nameOrPath: string): HarFileRow | undefined {
    return (
      (this.db.query(`SELECT * FROM files WHERE path = ?`).get(nameOrPath) as
        | HarFileRow
        | undefined) ??
      (this.db.query(`SELECT * FROM files WHERE name = ?`).get(nameOrPath) as
        | HarFileRow
        | undefined)
    );
  }

  private registerFile(absPath: string): void {
    const st = fs.statSync(absPath);
    this.db
      .query(
        `INSERT INTO files (path, name, size, mtime, status)
         VALUES (?, ?, ?, ?, 'pending')
         ON CONFLICT(path) DO UPDATE SET
           name=excluded.name, size=excluded.size, mtime=excluded.mtime`
      )
      .run(absPath, path.basename(absPath), st.size, Math.floor(st.mtimeMs));
  }

  // Scan a directory and register every *.har in it (does not index yet).
  scanFiles(dir: string): HarFileRow[] {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Not a directory: ${dir}`);
    }
    for (const f of fs.readdirSync(abs)) {
      if (f.toLowerCase().endsWith(".har")) this.registerFile(path.join(abs, f));
    }
    return this.listFiles();
  }

  // Map a user reference (arbitrary .har path, or a registered name/path) to a files row.
  // Registers a real path on the fly. Throws when it cannot be resolved.
  private resolveRow(nameOrPath: string): HarFileRow {
    if (fs.existsSync(nameOrPath) && fs.statSync(nameOrPath).isFile()) {
      const abs = path.resolve(nameOrPath);
      this.registerFile(abs);
      return this.db.query(`SELECT * FROM files WHERE path = ?`).get(abs) as HarFileRow;
    }
    const row = this.findRegistered(nameOrPath);
    if (!row) {
      throw new Error(
        `HAR not found or not indexed: ${nameOrPath}. Use har_index with a file or directory to add it.`
      );
    }
    return row;
  }

  private needsIndex(f: HarFileRow): boolean {
    if (f.status !== "ready") return true;
    try {
      const st = fs.statSync(f.path);
      return st.size !== f.size || Math.floor(st.mtimeMs) !== f.mtime;
    } catch {
      return true;
    }
  }

  // Ensure a referenced file is indexed; returns the fresh row.
  private async ensureRow(nameOrPath: string, force = false): Promise<HarFileRow> {
    let row = this.resolveRow(nameOrPath);
    if (force || this.needsIndex(row)) {
      await this.indexFile(row);
      row = this.db.query(`SELECT * FROM files WHERE id = ?`).get(row.id) as HarFileRow;
    }
    return row;
  }

  // Public: index one referenced file, returning an IndexResult (for har_index output).
  async ensureFileIndexed(nameOrPath: string, force = false): Promise<IndexResult> {
    const row = this.resolveRow(nameOrPath);
    if (force || this.needsIndex(row)) return await this.indexFile(row);
    return {
      name: row.name,
      path: row.path,
      entries: row.entry_count,
      ms: 0,
      status: row.status,
    };
  }

  // Index every registered file (skips ones missing on disk; pruneMissing() removes those).
  async ensureAllIndexed(force = false): Promise<IndexResult[]> {
    const out: IndexResult[] = [];
    for (const f of this.listFiles()) {
      if (!fs.existsSync(f.path)) continue;
      if (force || this.needsIndex(f)) out.push(await this.indexFile(f));
      else
        out.push({
          name: f.name,
          path: f.path,
          entries: f.entry_count,
          ms: 0,
          status: f.status,
        });
    }
    return out;
  }

  // ---- cleanup ----

  private deleteFileRows(fileId: number): void {
    if (this.fts) {
      this.db
        .query(
          `DELETE FROM entries_fts WHERE rowid IN (SELECT rowid FROM entries WHERE file_id=?)`
        )
        .run(fileId);
    }
    this.db.query(`DELETE FROM entries WHERE file_id=?`).run(fileId); // cascades bodies
    this.db.query(`DELETE FROM files WHERE id=?`).run(fileId);
  }

  vacuum(): void {
    this.db.exec("VACUUM");
  }

  // Remove indices whose HAR file no longer exists on disk. Returns the number removed.
  pruneMissing(): number {
    let removed = 0;
    for (const f of this.listFiles()) {
      if (!fs.existsSync(f.path)) {
        this.deleteFileRows(f.id);
        removed++;
      }
    }
    if (removed > 0) this.vacuum();
    return removed;
  }

  // Drop a specific file's index (by path or registered name) and reclaim space.
  forgetFile(nameOrPath: string): { name: string; path: string } {
    let row = this.findRegistered(nameOrPath);
    if (!row && fs.existsSync(nameOrPath)) {
      row = this.db
        .query(`SELECT * FROM files WHERE path = ?`)
        .get(path.resolve(nameOrPath)) as HarFileRow | undefined;
    }
    if (!row) throw new Error(`Not indexed: ${nameOrPath}`);
    this.deleteFileRows(row.id);
    this.vacuum();
    return { name: row.name, path: row.path };
  }

  // ---- indexing ----

  private async indexFile(f: HarFileRow): Promise<IndexResult> {
    const start = Date.now();
    this.db.exec(`UPDATE files SET status='indexing' WHERE id=${f.id}`);
    this.deleteFileRowsKeepFile(f.id);

    const insertEntry = this.db.query(
      `INSERT INTO entries
        (file_id, rid, uid, seq, method, scheme, host, path, url, status, status_text,
         started, app, req_mime, resp_mime, req_size, resp_size, resp_kind)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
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

    let count = 0;
    let seq = 0;
    this.db.exec("BEGIN");
    try {
      const stream = fs
        .createReadStream(f.path)
        .pipe(parserStream())
        .pipe(pick.asStream({ filter: /^log\.entries\.\d+/ }))
        .pipe(streamValues.asStream());

      for await (const chunk of stream as AsyncIterable<{ value: any }>) {
        const e = normalizeEntry(chunk.value, seq++);
        const info = insertEntry.run(
          f.id,
          e.rid,
          e.uid,
          e.seq,
          e.method,
          e.scheme,
          e.host,
          e.path,
          e.url,
          e.status,
          e.status_text,
          e.started,
          e.app,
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
        count++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      this.db.query(`UPDATE files SET status='error' WHERE id=?`).run(f.id);
      throw err;
    }

    const st = fs.statSync(f.path);
    this.db
      .query(
        `UPDATE files SET status='ready', entry_count=?, indexed_at=?, size=?, mtime=? WHERE id=?`
      )
      .run(count, Date.now(), st.size, Math.floor(st.mtimeMs), f.id);

    return {
      name: f.name,
      path: f.path,
      entries: count,
      ms: Date.now() - start,
      status: "ready",
    };
  }

  // Clear a file's entries/bodies/fts but keep the files row (used before re-indexing).
  private deleteFileRowsKeepFile(fileId: number): void {
    if (this.fts) {
      this.db
        .query(
          `DELETE FROM entries_fts WHERE rowid IN (SELECT rowid FROM entries WHERE file_id=?)`
        )
        .run(fileId);
    }
    this.db.query(`DELETE FROM entries WHERE file_id=?`).run(fileId);
  }

  // ---- queries ----

  async filter(params: FilterParams): Promise<EntrySummary[]> {
    let fileRow: HarFileRow | undefined;
    if (params.file) fileRow = await this.ensureRow(params.file);
    else await this.ensureAllIndexed();

    const where: string[] = [];
    const args: any[] = [];
    if (fileRow) {
      where.push(`e.file_id = ?`);
      args.push(fileRow.id);
    }
    if (params.host) {
      where.push(`e.host LIKE ?`);
      args.push(`%${params.host}%`);
    }
    if (params.method) {
      where.push(`e.method = ?`);
      args.push(params.method.toUpperCase());
    }
    if (params.mime) {
      where.push(`(e.resp_mime LIKE ? OR e.req_mime LIKE ?)`);
      args.push(`%${params.mime}%`, `%${params.mime}%`);
    }
    if (params.status != null) {
      where.push(`e.status = ?`);
      args.push(params.status);
    }
    if (params.kind) {
      where.push(`e.resp_kind = ?`);
      args.push(params.kind);
    }
    if (params.keyword) {
      where.push(`(e.url LIKE ? OR e.host LIKE ? OR e.path LIKE ?)`);
      const kw = `%${params.keyword}%`;
      args.push(kw, kw, kw);
    }
    const sql = `
      SELECT e.rowid, e.rid, e.uid, f.name AS file, e.seq, e.method, e.host, e.path,
             e.status, e.resp_size, e.resp_kind, e.resp_mime
      FROM entries e JOIN files f ON f.id = e.file_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY f.name, e.seq
      LIMIT ? OFFSET ?`;
    args.push(params.limit ?? this.config.filterLimit, params.offset ?? 0);
    const rows = this.db.query(sql).all(...args) as any[];
    return rows.map((r) => ({
      id: r.rid,
      uid: r.uid,
      file: r.file,
      seq: r.seq,
      method: r.method,
      host: r.host,
      path: r.path,
      status: r.status,
      respSize: r.resp_size,
      respKind: r.resp_kind,
      respMime: r.resp_mime,
    }));
  }

  async resolveEntry(
    rid: number,
    file?: string
  ): Promise<ResolvedEntry & { ambiguous?: string[] }> {
    let rows: any[];
    if (file) {
      const f = await this.ensureRow(file);
      rows = this.db
        .query(
          `SELECT e.rowid, e.file_id, f.name AS file_name, f.path AS file_path
           FROM entries e JOIN files f ON f.id=e.file_id
           WHERE e.rid=? AND e.file_id=?`
        )
        .all(rid, f.id) as any[];
    } else {
      await this.ensureAllIndexed();
      rows = this.db
        .query(
          `SELECT e.rowid, e.file_id, f.name AS file_name, f.path AS file_path
           FROM entries e JOIN files f ON f.id=e.file_id
           WHERE e.rid=?`
        )
        .all(rid) as any[];
    }
    if (rows.length === 0) throw new Error(`No entry with id=${rid}`);
    const chosen = rows[0];
    const entry = this.db
      .query(`SELECT * FROM entries WHERE rowid=?`)
      .get(chosen.rowid) as EntryRow;
    const fileRow = this.db
      .query(`SELECT * FROM files WHERE id=?`)
      .get(chosen.file_id) as HarFileRow;
    const ambiguous =
      rows.length > 1 ? (rows.map((r) => r.file_name) as string[]) : undefined;
    return { entry, file: fileRow, ambiguous };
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

  async search(
    query: string,
    scope: "meta" | "body" | "all",
    file: string | undefined,
    limit: number
  ): Promise<EntrySummary[]> {
    let fileId: number | undefined;
    if (file) fileId = (await this.ensureRow(file)).id;
    else await this.ensureAllIndexed();

    const rowids = new Set<number>();

    if ((scope === "meta" || scope === "all") && this.fts) {
      const phrase = '"' + query.replace(/"/g, '""') + '"';
      const sql = fileId
        ? `SELECT rowid FROM entries_fts WHERE entries_fts MATCH ? AND rowid IN (SELECT rowid FROM entries WHERE file_id=?) LIMIT ?`
        : `SELECT rowid FROM entries_fts WHERE entries_fts MATCH ? LIMIT ?`;
      const args = fileId ? [phrase, fileId, limit] : [phrase, limit];
      const rows = this.db.query(sql).all(...args) as any[];
      for (const r of rows) rowids.add(Number(r.rowid));
    } else if (scope === "meta" || scope === "all") {
      const kw = `%${query}%`;
      const sql = `SELECT rowid FROM entries WHERE (url LIKE ? OR host LIKE ? OR path LIKE ?) ${
        fileId ? "AND file_id=" + fileId : ""
      } LIMIT ?`;
      const rows = this.db.query(sql).all(kw, kw, kw, limit) as any[];
      for (const r of rows) rowids.add(Number(r.rowid));
    }

    if (scope === "body" || scope === "all") {
      const kw = `%${query}%`;
      const sql = `SELECT b.entry_rowid AS rowid FROM bodies b JOIN entries e ON e.rowid=b.entry_rowid
        WHERE e.resp_kind IN ('text','json') AND (CAST(b.resp_body AS TEXT) LIKE ? OR CAST(b.req_body AS TEXT) LIKE ?)
        ${fileId ? "AND e.file_id=" + fileId : ""}
        LIMIT ?`;
      const rows = this.db.query(sql).all(kw, kw, limit) as any[];
      for (const r of rows) rowids.add(Number(r.rowid));
    }

    if (rowids.size === 0) return [];
    const ids = [...rowids].slice(0, limit);
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT e.rid, e.uid, f.name AS file, e.seq, e.method, e.host, e.path, e.status,
                e.resp_size, e.resp_kind, e.resp_mime
         FROM entries e JOIN files f ON f.id=e.file_id
         WHERE e.rowid IN (${placeholders}) ORDER BY f.name, e.seq`
      )
      .all(...ids) as any[];
    return rows.map((r) => ({
      id: r.rid,
      uid: r.uid,
      file: r.file,
      seq: r.seq,
      method: r.method,
      host: r.host,
      path: r.path,
      status: r.status,
      respSize: r.resp_size,
      respKind: r.resp_kind,
      respMime: r.resp_mime,
    }));
  }
}
