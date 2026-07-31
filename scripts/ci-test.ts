// CI-safe test: runs against the bundled synthetic fixture (no external HAR, no secrets).
// Exercises path-based indexing, cleanup (pruneMissing / forgetFile) and decoding.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { toCurl } from "../src/har";
import { decodeBodyForDisplay } from "../src/protobuf";
import { Store } from "../src/store";
import type { DecodedField } from "../src/types";

const FIXTURE_DIR = path.join(import.meta.dir, "..", "tests", "fixtures");
const FIXTURE = path.join(FIXTURE_DIR, "tiny.har");
process.env.HAR_DB_PATH = path.join(os.tmpdir(), `har-mcp-ci-${Date.now()}.db`);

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

// 1. index by explicit file PATH (no directory configured)
const r1 = await store.ensureFileIndexed(FIXTURE, true);
check("index by path -> 2 entries", r1.entries === 2, `entries=${r1.entries}`);

// 2. scanFiles(dir) builds the registry
store.scanFiles(FIXTURE_DIR);
check(
  "registry has tiny.har",
  store.listFiles().some((f) => f.name === "tiny.har")
);

// 3. filter by explicit path
const byPath = await store.filter({ file: FIXTURE });
check("filter by path -> 2", byPath.length === 2, `n=${byPath.length}`);

// 4. filter across the registry (no file)
const all = await store.filter({});
check("filter all -> 2", all.length === 2, `n=${all.length}`);

// 5. decode the protobuf response of id=2: expect {1: 42, 2: "hi"}
const e2 = await store.resolveEntry(2, FIXTURE);
const b2 = store.getBody(e2.entry.rowid);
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

// 6. search
const s = await store.search("example", "meta", FIXTURE, 10);
check("search 'example' -> hits", s.length >= 1, `n=${s.length}`);

// 7. curl
const e1 = await store.resolveEntry(1, FIXTURE);
const b1 = store.getBody(e1.entry.rowid);
const curl = toCurl(
  e1.entry.url ?? "",
  e1.entry.method,
  JSON.parse(b1.req_headers ?? "[]"),
  b1.req_body ?? new Uint8Array(0),
  (b1.req_body_enc as "text" | "binary") ?? "text"
);
check("generate curl", curl.startsWith("curl -X GET"), curl.slice(0, 40));

// 8. pruneMissing: index a temp copy, delete it, prune removes it
const tmpHar = path.join(os.tmpdir(), `har-mcp-ci-tmp-${Date.now()}.har`);
fs.copyFileSync(FIXTURE, tmpHar);
await store.ensureFileIndexed(tmpHar, true);
check("temp file registered", store.listFiles().some((f) => f.path === tmpHar));
fs.rmSync(tmpHar);
const pruned = store.pruneMissing();
check(
  "pruneMissing removed temp",
  pruned >= 1 && !store.listFiles().some((f) => f.path === tmpHar),
  `pruned=${pruned}`
);

// 9. forgetFile drops the fixture's index
const forgotten = store.forgetFile(FIXTURE);
check(
  "forget removes from registry",
  forgotten.name === "tiny.har" && !store.listFiles().some((f) => f.name === "tiny.har")
);

console.log(`\n==== CI RESULT: ${pass} passed, ${fail} failed ====`);
store.close();
process.exit(fail === 0 ? 0 : 1);
