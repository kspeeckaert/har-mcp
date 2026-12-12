// CI-safe test: runs against the bundled synthetic fixture (no external HAR, no secrets).
// Exercises companion .har.db indexing, query, decoding, and cleanup.
import fs from "node:fs";
import path from "node:path";
import { getHarDbPath, loadConfig } from "../src/config";
import { parseStartedUs, toCurl } from "../src/har";
import { decodeBodyForDisplay } from "../src/protobuf";
import { Store } from "../src/store";
import type { DecodedField } from "../src/types";

const FIXTURE_DIR = path.join(import.meta.dir, "..", "tests", "fixtures");
const FIXTURE = path.join(FIXTURE_DIR, "tiny.har");
const FIXTURE_DB = getHarDbPath(FIXTURE);

const config = loadConfig([]);
const store = new Store(config);

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}${detail ? "  (" + detail + ")" : ""}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? "  (" + detail + ")" : ""}`);
  }
}

// 1. index by explicit file PATH -> creates companion tiny.har.db
const r1 = await store.ensureFileIndexed(FIXTURE, true);
check("index starts in background", r1.status === "creating" && fs.existsSync(FIXTURE_DB), `db=${r1.dbPath}`);
const journalMode = store.getDb(FIXTURE).db.query("PRAGMA journal_mode").get() as { journal_mode: string };
check("uses rollback journal", journalMode.journal_mode === "delete", `mode=${journalMode.journal_mode}`);
const fixtureDb = store.getDb(FIXTURE);
async function waitReady(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const status = fixtureDb.getMeta().status;
    if (status === "ready") return;
    if (status === "error") throw new Error("fixture indexing failed");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("fixture indexing timed out");
}
const duplicateStart = fixtureDb.startIndex(true);
check("repeated indexing reports creating", duplicateStart.status === "creating");
await waitReady();
check("index completes", fixtureDb.getMeta().entry_count === 2, `n=${fixtureDb.getMeta().entry_count}`);

// 2. scanFiles(dir) checks directory for *.har and reads sidecar status
const files = store.scanFiles(FIXTURE_DIR);
check(
  "scanFiles has tiny.har ready",
  files.some((f) => f.name === "tiny.har" && f.status === "ready")
);

// 3. filter by explicit path
const byPath = await store.filter({ file: FIXTURE });
check("filter by path -> 2 entries", byPath.length === 2, `n=${byPath.length}`);

// 4. decode the protobuf response of id=1 (second entry): expect {1: 42, 2: "hi"}
const e2 = await store.resolveEntry(1, FIXTURE);
const b2 = store.getBody(FIXTURE, e2.entry.rowid);
const d = decodeBodyForDisplay(
  b2.resp_body ?? new Uint8Array(0),
  e2.entry.resp_kind ?? "protobuf",
  {}
);
const fields: DecodedField[] = d.fields ?? [];
const f1 = fields.find((f) => f.field === 1);
const f2 = fields.find((f) => f.field === 2);
check(
  "decode protobuf field1 == 42",
  f1?.value.type === "varint" && f1.value.value === 42n,
  f1 ? JSON.stringify(f1.value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : "absent"
);
check('decode protobuf field2 == "hi"', f2?.value.type === "string" && f2.value.value === "hi");

// 5. search
const s = await store.search(FIXTURE, "example", "meta", 10);
check("search 'example' -> hits", s.length >= 1, `n=${s.length}`);

// 6. curl for id=0 (first entry)
const e1 = await store.resolveEntry(0, FIXTURE);
const b1 = store.getBody(FIXTURE, e1.entry.rowid);
const curl = toCurl(
  e1.entry.url ?? "",
  e1.entry.method,
  JSON.parse(b1.req_headers ?? "[]"),
  b1.req_body ?? new Uint8Array(0),
  (b1.req_body_enc as "text" | "binary") ?? "text"
);
check("generate curl", curl.startsWith("curl -X GET"), curl.slice(0, 40));

// 6a. startedDateTime parser
const usAt = (iso: string, extraUs = 0) => Date.parse(iso) * 1000 + extraUs;
check(
  "parse Z with 3 fraction digits",
  parseStartedUs("2026-01-01T00:00:01.123Z") === usAt("2026-01-01T00:00:01.123Z")
);
check(
  "parse 6 fraction digits",
  parseStartedUs("2026-01-01T00:00:01.123456Z") === usAt("2026-01-01T00:00:01.123Z", 456)
);
check(
  "parse +02:00 offset",
  parseStartedUs("2026-01-01T01:00:01.000+02:00") === usAt("2025-12-31T23:00:01.000Z")
);
check(
  "parse -05:30 offset",
  parseStartedUs("2026-01-01T00:00:00-05:30") === usAt("2026-01-01T05:30:00.000Z")
);
check("refuse missing value", parseStartedUs(undefined) === null);
check("refuse invalid date", parseStartedUs("2026-02-31T00:00:00Z") === null);
check("refuse missing time zone", parseStartedUs("2026-01-01T00:00:00") === null);

async function indexReady(file: string): Promise<void> {
  const db = store.getDb(file);
  db.startIndex(true);
  for (let i = 0; i < 200; i++) {
    const status = db.getMeta().status;
    if (status === "ready") return;
    if (status === "error") throw new Error(`indexing failed: ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`indexing timed out: ${file}`);
}

// 6b. Safari-style HAR: no _id, entries not in time order
const SAFARI = path.join(FIXTURE_DIR, "safari-style.har");
await indexReady(SAFARI);
const safari = await store.filter({ file: SAFARI });
check(
  "safari: IDs follow time order, ties follow file order, no time is last",
  safari.map((r) => `${r.id}${r.path}`).join(" ") === "0/a 1/b0 2/b 3/b2 4/c 5/none",
  safari.map((r) => `${r.id}${r.path}`).join(" ")
);
check(
  "safari: one entry without a valid time",
  store.getDb(SAFARI).getMeta().invalid_started === 1,
  `n=${store.getDb(SAFARI).getMeta().invalid_started}`
);
const sb = await store.resolveEntry(2, SAFARI);
const sbBody = store.getBody(SAFARI, sb.entry.rowid);
check(
  "safari: postData without encoding is text",
  sbBody.req_body_enc === "text" &&
    Buffer.from(sbBody.req_body ?? new Uint8Array(0)).toString("utf8") === "hello=world"
);

// 6c. Proxyman-style HAR: string _id in another order than the time order
const PROXYMAN = path.join(FIXTURE_DIR, "proxyman-style.har");
await indexReady(PROXYMAN);
const proxyman = await store.filter({ file: PROXYMAN });
check(
  "proxyman: _id is ignored, IDs follow time order",
  proxyman.map((r) => `${r.id}${r.path}`).join(" ") === "0/proto 1/first 2/last",
  proxyman.map((r) => `${r.id}${r.path}`).join(" ")
);
const pp = await store.resolveEntry(0, PROXYMAN);
const ppBody = store.getBody(PROXYMAN, pp.entry.rowid);
const ppFields: DecodedField[] =
  decodeBodyForDisplay(ppBody.req_body ?? new Uint8Array(0), "protobuf", {}).fields ?? [];
const ppF1 = ppFields.find((f) => f.field === 1);
check(
  "proxyman: postData with base64 encoding is decoded",
  ppBody.req_body_enc === "binary" && ppF1?.value.type === "varint" && ppF1.value.value === 42n
);
store.forgetFile(SAFARI);
store.forgetFile(PROXYMAN);

// 7. forgetFile drops the sidecar .har.db
const forgotten = store.forgetFile(FIXTURE);
check(
  "forget removes sidecar .har.db",
  forgotten.name === "tiny.har" && !fs.existsSync(FIXTURE_DB),
  `deleted=${forgotten.dbPath}`
);

console.log(`\n==== CI RESULT: ${pass} passed, ${fail} failed ====`);
store.close();
process.exit(fail === 0 ? 0 : 1);
