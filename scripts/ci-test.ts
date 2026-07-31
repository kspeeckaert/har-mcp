// CI-safe test: runs against the bundled synthetic fixture (no external HAR, no secrets).
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { toCurl } from "../src/har";
import { decodeBodyForDisplay } from "../src/protobuf";
import { Store } from "../src/store";
import type { DecodedField } from "../src/types";

const FIXTURE_DIR = path.join(import.meta.dir, "..", "tests", "fixtures");
process.env.HAR_DIR = FIXTURE_DIR;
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

store.scanFiles();
const files = store.listFiles();
check("fixture: 1 file", files.length === 1, `got ${files.length}`);

const idx = await store.ensureAllIndexed(true);
const total = idx.reduce((s, r) => s + r.entries, 0);
check("fixture: 2 entries indexed", total === 2, `total=${total}`);

const all = await store.filter({});
check("filter all -> 2", all.length === 2, `n=${all.length}`);

const byHost = await store.filter({ host: "api.example.com" });
check("filter host -> 2", byHost.length === 2, `n=${byHost.length}`);

const e1 = await store.resolveEntry(1, "tiny.har");
check("get id=1 is GET 200", e1.entry.method === "GET" && e1.entry.status === 200);

// decode the protobuf response of id=2: expect {1: 42, 2: "hi"}
const e2 = await store.resolveEntry(2, "tiny.har");
const b2 = store.getBody(e2.entry.rowid);
const d = decodeBodyForDisplay(b2.resp_body ?? new Uint8Array(0), e2.entry.resp_kind ?? "protobuf", {});
const fields: DecodedField[] = d.fields ?? [];
const f1 = fields.find((f) => f.field === 1);
const f2 = fields.find((f) => f.field === 2);
check(
  "decode protobuf field1 == 42",
  f1?.value.type === "varint" && f1.value.value === 42n,
  f1 ? JSON.stringify(f1.value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : "absent"
);
check("decode protobuf field2 == \"hi\"", f2?.value.type === "string" && f2.value.value === "hi");

const s = await store.search("example", "meta", undefined, 10);
check("search 'example' -> hits", s.length >= 1, `n=${s.length}`);

const b1 = store.getBody(e1.entry.rowid);
const reqHeaders = JSON.parse(b1.req_headers ?? "[]");
const curl = toCurl(
  e1.entry.url ?? "",
  e1.entry.method,
  reqHeaders,
  b1.req_body ?? new Uint8Array(0),
  (b1.req_body_enc as "text" | "binary") ?? "text"
);
check("generate curl", curl.startsWith("curl -X GET"), curl.slice(0, 40));

console.log(`\n==== CI RESULT: ${pass} passed, ${fail} failed ====`);
store.close();
process.exit(fail === 0 ? 0 : 1);
