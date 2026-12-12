import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { parserStream } from "stream-json";
import { pick } from "stream-json/filters/pick.js";
import { streamValues } from "stream-json/streamers/stream-values.js";
import { getHarDbPath, type Config } from "./config";
import { normalizeEntry } from "./har";
import type {
  BodyRecord,
  EntryRow,
  EntrySummary,
  HarFileRow,
  ResolvedEntry,
} from "./types";

// Bump when the sidecar schema changes. A sidecar with another version is rebuilt.
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  path TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  entry_count INTEGER DEFAULT 0,
  invalid_started INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  indexed_at INTEGER
);
CREATE TABLE IF NOT EXISTS entries (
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
CREATE INDEX IF NOT EXISTS idx_entries_host ON entries(host);
CREATE INDEX IF NOT EXISTS idx_entries_method ON entries(method);
CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_id ON entries(id);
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
  file: string;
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
  dbPath: string;
  entries: number;
  ms: number;
  status: string;
}

export class IndexingError extends Error {
  constructor(
    readonly file: string,
    readonly dbPath: string
  ) {
    super("正在创建");
    this.name = "IndexingError";
  }
}

export class HarDb {
  readonly db: Database;
  readonly harPath: string;
  readonly dbPath: string;
  private fts = false;
  private indexPromise: Promise<IndexResult> | null = null;

  constructor(harPath: string) {
    this.harPath = path.resolve(harPath);
    this.dbPath = getHarDbPath(this.harPath);

    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath, { create: true });
    this.db.exec("PRAGMA foreign_keys=ON;");
    const { user_version } = this.db.query("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (user_version !== SCHEMA_VERSION) {
      this.db.exec(
        "DROP TABLE IF EXISTS entries_fts; DROP TABLE IF EXISTS bodies; DROP TABLE IF EXISTS entries; DROP TABLE IF EXISTS meta;"
      );
    }
    this.db.exec(SCHEMA);
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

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

  getMeta(): HarFileRow {
    const row = this.db
      .query(`SELECT * FROM meta WHERE path = ?`)
      .get(this.harPath) as any;

    if (row) {
      return {
        path: row.path,
        name: row.name,
        dbPath: this.dbPath,
        size: row.size,
        mtime: row.mtime,
        entry_count: row.entry_count,
        invalid_started: row.invalid_started ?? 0,
        status: row.status,
        indexed_at: row.indexed_at,
      };
    }

    const name = path.basename(this.harPath);
    if (!fs.existsSync(this.harPath)) {
      return {
        path: this.harPath,
        name,
        dbPath: this.dbPath,
        size: null,
        mtime: null,
        entry_count: 0,
        invalid_started: 0,
        status: "missing",
        indexed_at: null,
      };
    }

    const st = fs.statSync(this.harPath);
    return {
      path: this.harPath,
      name,
      dbPath: this.dbPath,
      size: st.size,
      mtime: Math.floor(st.mtimeMs),
      entry_count: 0,
      invalid_started: 0,
      status: "unindexed",
      indexed_at: null,
    };
  }

  needsIndex(): boolean {
    const meta = this.getMeta();
    if (meta.status !== "ready") return true;
    if (!fs.existsSync(this.harPath)) return false;
    try {
      const st = fs.statSync(this.harPath);
      return st.size !== meta.size || Math.floor(st.mtimeMs) !== meta.mtime;
    } catch {
      return true;
    }
  }

  startIndex(force = false): IndexResult {
    if (this.indexPromise) return this.indexResult("creating");
    if (!fs.existsSync(this.harPath)) {
      throw new Error(`HAR file not found: ${this.harPath}`);
    }

    const st = fs.statSync(this.harPath);
    if (!force && !this.needsIndex()) return this.indexResult("ready");

    const name = path.basename(this.harPath);
    this.db
      .query(
        `INSERT INTO meta (path, name, size, mtime, entry_count, status, indexed_at)
         VALUES (?, ?, ?, ?, 0, 'creating', ?)
         ON CONFLICT(path) DO UPDATE SET
           size=excluded.size, mtime=excluded.mtime, status='creating'`
      )
      .run(this.harPath, name, st.size, Math.floor(st.mtimeMs), Date.now());

    const promise = this.buildIndex();
    this.indexPromise = promise;
    void promise.then(
      () => {
        if (this.indexPromise === promise) this.indexPromise = null;
      },
      () => {
        if (this.indexPromise === promise) this.indexPromise = null;
      }
    );
    return this.indexResult("creating");
  }

  private indexResult(status: string): IndexResult {
    const meta = this.getMeta();
    return {
      name: path.basename(this.harPath),
      path: this.harPath,
      dbPath: this.dbPath,
      entries: meta.entry_count,
      ms: 0,
      status,
    };
  }

  private async buildIndex(): Promise<IndexResult> {
    const name = path.basename(this.harPath);
    const start = Date.now();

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

    let count = 0;
    let invalidStarted = 0;
    let seq = 0;
    try {
      this.clearEntries();
      this.db.exec("BEGIN");

      const stream = fs
        .createReadStream(this.harPath)
        .pipe(parserStream())
        .pipe(pick.asStream({ filter: /^log\.entries\.\d+/ }))
        .pipe(streamValues.asStream());

      for await (const chunk of stream as AsyncIterable<{ value: any }>) {
        const e = normalizeEntry(chunk.value, seq++);
        if (e.started_us === null) invalidStarted++;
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
        count++;
      }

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
        // No transaction may have been opened.
      }
      this.db.query(`UPDATE meta SET status='error' WHERE path=?`).run(this.harPath);
      throw err;
    }

    const currentSt = fs.statSync(this.harPath);
    this.db
      .query(
        `UPDATE meta SET status='ready', entry_count=?, invalid_started=?, indexed_at=?, size=?, mtime=? WHERE path=?`
      )
      .run(
        count,
        invalidStarted,
        Date.now(),
        currentSt.size,
        Math.floor(currentSt.mtimeMs),
        this.harPath
      );

    return {
      name,
      path: this.harPath,
      dbPath: this.dbPath,
      entries: count,
      ms: Date.now() - start,
      status: "ready",
    };
  }

  private clearEntries(): void {
    if (this.fts) {
      this.db.query(`DELETE FROM entries_fts`).run();
    }
    this.db.query(`DELETE FROM entries`).run(); // cascades bodies
  }

  isCreating(): boolean {
    return this.indexPromise !== null;
  }

  filter(params: Omit<FilterParams, "file">, defaultLimit = 100): EntrySummary[] {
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
      SELECT rowid, id, seq, method, host, path, status, resp_size, resp_kind, resp_mime
      FROM entries
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY id
      LIMIT ? OFFSET ?`;
    args.push(params.limit ?? defaultLimit, params.offset ?? 0);

    const rows = this.db.query(sql).all(...args) as any[];
    const fileName = path.basename(this.harPath);
    return rows.map((r) => ({
      id: r.id,
      file: fileName,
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

  getEntry(id: number): EntryRow {
    const entry = this.db
      .query(`SELECT * FROM entries WHERE id=?`)
      .get(id) as EntryRow | undefined;
    if (!entry) {
      throw new Error(`No entry with id=${id} in ${path.basename(this.harPath)}`);
    }
    return entry;
  }

  getBody(rowid: number): BodyRecord {
    const row = this.db
      .query(`SELECT * FROM bodies WHERE entry_rowid=?`)
      .get(rowid) as any | undefined;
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

  search(
    query: string,
    scope: "meta" | "body" | "all",
    limit: number
  ): EntrySummary[] {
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
    const fileName = path.basename(this.harPath);
    return rows.map((r) => ({
      id: r.id,
      file: fileName,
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

export class Store {
  private dbs = new Map<string, HarDb>();

  constructor(private config: Config) {}

  close(): void {
    for (const db of this.dbs.values()) {
      db.close();
    }
    this.dbs.clear();
  }

  getDb(harPath: string): HarDb {
    const abs = path.resolve(harPath);
    let inst = this.dbs.get(abs);
    if (!inst) {
      inst = new HarDb(abs);
      this.dbs.set(abs, inst);
    }
    return inst;
  }

  // Scan a directory and return status for every *.har found in it
  scanFiles(dir: string): HarFileRow[] {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Not a directory: ${dir}`);
    }
    const list: HarFileRow[] = [];
    for (const f of fs.readdirSync(abs)) {
      if (f.toLowerCase().endsWith(".har")) {
        const full = path.join(abs, f);
        const db = this.getDb(full);
        list.push(db.getMeta());
      }
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
  }

  ensureFileIndexed(harPath: string, force = false): IndexResult {
    const db = this.getDb(harPath);
    return db.startIndex(force);
  }

  ensureAllIndexed(dir: string, force = false): IndexResult[] {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Not a directory: ${dir}`);
    }
    const out: IndexResult[] = [];
    for (const f of fs.readdirSync(abs)) {
      if (f.toLowerCase().endsWith(".har")) {
        const full = path.join(abs, f);
        const db = this.getDb(full);
        out.push(db.startIndex(force));
      }
    }
    return out;
  }

  forgetFile(harPath: string): { name: string; path: string; dbPath: string } {
    const abs = path.resolve(harPath);
    const inst = this.dbs.get(abs);
    if (inst?.isCreating()) {
      throw new IndexingError(inst.harPath, inst.dbPath);
    }
    if (inst) {
      inst.close();
      this.dbs.delete(abs);
    }
    const dbPath = getHarDbPath(abs);
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`);
    if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`);
    return { name: path.basename(abs), path: abs, dbPath };
  }

  async filter(params: FilterParams): Promise<EntrySummary[]> {
    const db = this.readyDb(params.file);
    return db.filter(params, this.config.filterLimit);
  }

  async resolveEntry(id: number, file: string): Promise<ResolvedEntry> {
    const db = this.readyDb(file);
    const entry = db.getEntry(id);
    const fileRow = db.getMeta();
    return { entry, file: fileRow };
  }

  getBody(file: string, rowid: number): BodyRecord {
    const db = this.getDb(file);
    return db.getBody(rowid);
  }

  async search(
    file: string,
    query: string,
    scope: "meta" | "body" | "all",
    limit: number
  ): Promise<EntrySummary[]> {
    const db = this.readyDb(file);
    return db.search(query, scope, limit);
  }

  private readyDb(file: string): HarDb {
    const db = this.getDb(file);
    const meta = db.getMeta();
    if (db.isCreating()) throw new IndexingError(db.harPath, db.dbPath);
    if (meta.status === "error") {
      throw new Error(`HAR 索引创建失败，请重新调用 har_index: ${db.harPath}`);
    }
    if (db.needsIndex()) {
      db.startIndex();
      throw new IndexingError(db.harPath, db.dbPath);
    }
    return db;
  }
}
