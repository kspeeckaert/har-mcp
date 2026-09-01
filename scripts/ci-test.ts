// CI-safe test: runs against the bundled synthetic fixture (no external HAR, no secrets).
// Exercises companion .har.db indexing, query, decoding, and cleanup.
import fs from "node:fs";
import path from "node:path";
import { getHarDbPath, loadConfig } from "../src/config";
import { toCurl } from "../src/har";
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

// 4. decode the protobuf response of id=2: expect {1: 42, 2: "hi"}
const e2 = await store.resolveEntry(2, FIXTURE);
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

// 6. curl
const e1 = await store.resolveEntry(1, FIXTURE);
const b1 = store.getBody(FIXTURE, e1.entry.rowid);
const curl = toCurl(
  e1.entry.url ?? "",
  e1.entry.method,
  JSON.parse(b1.req_headers ?? "[]"),
  b1.req_body ?? new Uint8Array(0),
  (b1.req_body_enc as "text" | "binary") ?? "text"
);
check("generate curl", curl.startsWith("curl -X GET"), curl.slice(0, 40));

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
