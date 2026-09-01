import path from "node:path";
import { loadConfig } from "../src/config";
import { diffFields, renderDiff } from "../src/diff";
import { classifyKind } from "../src/har";
import { decodeBodyForDisplay, selectPath } from "../src/protobuf";
import { Store } from "../src/store";
import type { DecodedField } from "../src/types";

const HAR_DIR =
  process.env.HAR_DIR || "/Users/yangyang/Workspace/receipt-android/devdata/har";

const config = loadConfig([]);
const store = new Store(config);

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}${detail ? "  (" + detail + ")" : ""}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? "  (" + detail + ")" : ""}`);
  }
}
function snippet(s: string, n = 400): string {
  return s.length > n ? s.slice(0, n) + ` …(+${s.length - n})` : s;
}

console.log(`HAR_DIR = ${HAR_DIR}\n`);

// 1. scan
const files = store.scanFiles(HAR_DIR);
console.log(`[1] scan: ${files.length} files`);
check("scan found 7 files", files.length === 7, `got ${files.length}`);

// 2. index all
console.log(`\n[2] index all`);
const idx = await store.ensureAllIndexed(HAR_DIR, true);
while (store.scanFiles(HAR_DIR).some((f) => f.status === "creating")) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
const readyIdx = await store.ensureAllIndexed(HAR_DIR, false);
const total = readyIdx.reduce((s, r) => s + r.entries, 0);
for (const r of readyIdx) console.log(`    ${r.name}: ${r.entries} entries in ${r.ms}ms (db=${r.dbPath})`);
check("indexed total == 415", total === 415, `total=${total}`);
const big = readyIdx.find((r) => r.name.includes("谷歌商店"));
check("big file == 385", big?.entries === 385, `big=${big?.entries}`);

const bigPath = big ? big.path : files[0].path;

// 3. filter by host
console.log(`\n[3] filter host=play-fe.googleapis.com in ${path.basename(bigPath)}`);
const pf = await store.filter({ file: bigPath, host: "play-fe.googleapis.com", limit: 10 });
console.log(`    ${pf.length} rows; first:`, pf[0]);
check("filter play-fe > 0", pf.length > 0, `n=${pf.length}`);

// 4. filter keyword acquire
console.log(`\n[4] filter keyword=acquire`);
const acq = await store.filter({ file: bigPath, keyword: "acquire", limit: 30 });
console.log(`    ${acq.length} rows`);
for (const a of acq.slice(0, 6))
  console.log(`      id=${a.id} ${a.method} ${a.path} -> ${a.status} [${a.respKind}]`);
check("filter acquire > 0", acq.length > 0, `n=${acq.length}`);

// 5. get body + decode a protobuf/grpc response
console.log(`\n[5] decode a protobuf response`);
const protoish = acq.find((a) => a.respKind === "protobuf" || a.respKind === "grpc");
const target = protoish ?? acq[0];
let decodedOk = false;
let firstFields: DecodedField[] = [];
if (target && target.id != null) {
  const { entry } = await store.resolveEntry(target.id, bigPath);
  const body = store.getBody(bigPath, entry.rowid);
  const buf = body.resp_body ?? new Uint8Array(0);
  const d = decodeBodyForDisplay(buf, entry.resp_kind ?? "protobuf", {
    maxDepth: config.decodeMaxDepth,
  });
  firstFields = d.fields ?? d.frames?.[0] ?? [];
  decodedOk = firstFields.length > 0;
  console.log(`    id=${target.id} kind=${d.kind} respSize=${buf.length} fields=${firstFields.length}`);
  console.log("    decode snippet:\n" + snippet(d.text, 500).replace(/^/gm, "      "));
}
check("decode response yields fields", decodedOk);

// 6. diff two acquire responses
console.log(`\n[6] diff two acquire responses`);
const withId = acq.filter((a) => a.id != null && (a.respKind === "protobuf" || a.respKind === "grpc"));
if (withId.length >= 2) {
  const da = await (async () => {
    const { entry } = await store.resolveEntry(withId[0].id!, bigPath);
    const b = store.getBody(bigPath, entry.rowid);
    return decodeBodyForDisplay(b.resp_body ?? new Uint8Array(0), entry.resp_kind ?? "protobuf", {}).fields ?? [];
  })();
  const db = await (async () => {
    const { entry } = await store.resolveEntry(withId[1].id!, bigPath);
    const b = store.getBody(bigPath, entry.rowid);
    return decodeBodyForDisplay(b.resp_body ?? new Uint8Array(0), entry.resp_kind ?? "protobuf", {}).fields ?? [];
  })();
  const lines = diffFields(da, db);
  console.log(`    idA=${withId[0].id} idB=${withId[1].id} diffs=${lines.length}`);
  console.log("    diff snippet:\n" + snippet(renderDiff(lines), 400).replace(/^/gm, "      "));
  check("diff runs (returns array)", Array.isArray(lines));
} else {
  check("diff runs (returns array)", false, "need >=2 protobuf acquire entries");
}

// 7. search
console.log(`\n[7] search 'acquire' (meta FTS)`);
const s = await store.search(bigPath, "acquire", "meta", 10);
console.log(`    ${s.length} hits`);
check("search meta > 0", s.length > 0, `n=${s.length}`);

// 8. Gaia ID hunt: decode an acquire REQUEST body, look for a long numeric token
console.log(`\n[8] Gaia ID hunt in acquire request bodies`);
let gaiaFound = false;
const postAcq = acq.filter((a) => a.method === "POST" && a.id != null);
for (const a of postAcq.slice(0, 5)) {
  const { entry } = await store.resolveEntry(a.id!, bigPath);
  const body = store.getBody(bigPath, entry.rowid);
  const buf = body.req_body ?? new Uint8Array(0);
  if (buf.length === 0) continue;
  const kind = classifyKind(entry.req_mime ?? undefined, buf);
  const d = decodeBodyForDisplay(buf, kind, { maxDepth: config.decodeMaxDepth });
  const text = d.text;
  const m = text.match(/-?\d{15,20}/);
  if (m) {
    gaiaFound = true;
    console.log(`    id=${a.id} kind=${kind} long-number candidate: ${m[0]}`);
    console.log("    request decode snippet:\n" + snippet(text, 500).replace(/^/gm, "      "));
    if (d.fields) {
      for (const p of ["1.11", "2.1.11", "1.1.11"]) {
        const sel = selectPath(d.fields, p);
        if (sel && !Array.isArray(sel) && sel.type === "string")
          console.log(`    selectPath(${p}) = "${sel.value}"`);
      }
    }
    break;
  }
}
check("decoded an acquire request body", postAcq.length > 0, `${postAcq.length} POST acquire`);
console.log(`    Gaia-like long number found: ${gaiaFound}`);

console.log(`\n==== RESULT: ${pass} passed, ${fail} failed ====`);
store.close();
process.exit(fail === 0 ? 0 : 1);
