// CI-safe test: runs against the bundled fixtures and temporary files (no external HAR, no secrets).
// Exercises the in-memory store, handles, guards, ID order, decoding and search.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isIdSegment, jsonShape, templatePath } from "../src/analysis";
import { loadConfig } from "../src/config";
import { parseStartedUs, toCurl } from "../src/har";
import { decodeBodyForDisplay } from "../src/protobuf";
import { maskValue, redactHeaders } from "../src/redact";
import { Store, UnknownHandleError } from "../src/store";
import type { DecodedField } from "../src/types";

const FIXTURE_DIR = path.join(import.meta.dir, "..", "tests", "fixtures");
const TINY = path.join(FIXTURE_DIR, "tiny.har");
const SAFARI = path.join(FIXTURE_DIR, "safari-style.har");
const PROXYMAN = path.join(FIXTURE_DIR, "proxyman-style.har");

const store = new Store(loadConfig([]));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "har-mcp-test-"));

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

async function waitDone(handle: string): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const s = store.status(handle).status;
    if (s !== "creating") return s;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("indexing timed out");
}

function errorOf(fn: () => unknown): string {
  try {
    fn();
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function writeTmp(name: string, content: unknown): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
  return p;
}

const entry = (url: string, started = "2026-01-01T00:00:00.000Z") => ({
  startedDateTime: started,
  time: 1,
  request: { method: "GET", url, httpVersion: "HTTP/1.1", headers: [], cookies: [], queryString: [] },
  response: { status: 200, statusText: "OK", httpVersion: "HTTP/1.1", headers: [], cookies: [], content: { size: 0, mimeType: "text/plain" } },
  cache: {},
  timings: { send: 0, wait: 1, receive: 0 },
});
const creator = { name: "har-mcp-test", version: "1.0" };

// 1. open, index, handles
const h1 = store.open(TINY).handle;
check("open returns a handle", typeof h1 === "string" && h1.length > 0);
check("index completes", (await waitDone(h1)) === "ready", JSON.stringify(store.status(h1)));
check("entry count", store.status(h1).entryCount === 2);
const h2 = store.open(TINY).handle;
check("second open returns another handle", h2 !== h1);
check("second open does not parse again", store.status(h2).status === "ready" && store.fileCount === 1);

// 2. filter, decode, search, curl
const rows = store.filter(h1, {});
check("filter -> IDs 0 and 1", rows.map((r) => r.id).join(",") === "0,1");
const tinyDb = store.ready(h1);
const e1 = tinyDb.getEntry(1);
const d = decodeBodyForDisplay(tinyDb.getBody(e1.rowid).resp_body ?? new Uint8Array(0), e1.resp_kind ?? "protobuf", {});
const fields: DecodedField[] = d.fields ?? [];
const f1 = fields.find((f) => f.field === 1);
const f2 = fields.find((f) => f.field === 2);
check("decode protobuf field1 == 42", f1?.value.type === "varint" && f1.value.value === 42n);
check('decode protobuf field2 == "hi"', f2?.value.type === "string" && f2.value.value === "hi");
check("search 'example' -> hits", store.search(h1, "example", "meta", 10).length >= 1);
const e0 = tinyDb.getEntry(0);
const b0 = tinyDb.getBody(e0.rowid);
const curl = toCurl(
  e0.url ?? "",
  e0.method,
  JSON.parse(b0.req_headers ?? "[]"),
  b0.req_body ?? new Uint8Array(0),
  (b0.req_body_enc as "text" | "binary") ?? "text"
);
check("generate curl", curl.startsWith("curl -X GET"), curl.slice(0, 40));

// 2a. header redaction
check("mask long value", maskValue("Bearer abcdefghijklmnopqrstuvwxyz") === "Bearer… (33 chars)");
check("mask short value completely", maskValue("sid=1") === "… (5 chars)");
const saved = process.env.HAR_REDACT_HEADERS;
delete process.env.HAR_REDACT_HEADERS;
const names = loadConfig([]).redactHeaders;
const redacted = redactHeaders(JSON.parse(b0.req_headers ?? "[]"), names);
check(
  "redact masks Authorization and Cookie, keeps others",
  redacted.find((h) => h.name === "Authorization")?.value === "Bearer… (33 chars)" &&
    redacted.find((h) => h.name === "Cookie")?.value === "… (5 chars)" &&
    redacted.find((h) => h.name === "accept")?.value === "application/json"
);
check(
  "redact masks Set-Cookie in responses",
  redactHeaders(JSON.parse(b0.resp_headers ?? "[]"), names).find((h) => h.name === "Set-Cookie")
    ?.value === "sessio… (42 chars)"
);
process.env.HAR_REDACT_HEADERS = " X-Custom , authorization ";
const custom = loadConfig([]).redactHeaders;
check("HAR_REDACT_HEADERS replaces the list", custom.has("x-custom") && custom.has("authorization") && !custom.has("cookie"));
process.env.HAR_REDACT_HEADERS = "";
check("empty HAR_REDACT_HEADERS masks nothing", loadConfig([]).redactHeaders.size === 0);
if (saved === undefined) delete process.env.HAR_REDACT_HEADERS;
else process.env.HAR_REDACT_HEADERS = saved;

// 2b. output format setting
const savedFormat = process.env.HAR_OUTPUT_FORMAT;
delete process.env.HAR_OUTPUT_FORMAT;
check("output format defaults to json", loadConfig([]).outputFormat === "json");
process.env.HAR_OUTPUT_FORMAT = " GCF ";
check("HAR_OUTPUT_FORMAT=gcf", loadConfig([]).outputFormat === "gcf");
process.env.HAR_OUTPUT_FORMAT = "yaml";
check("unknown output format falls back to json", loadConfig([]).outputFormat === "json");
if (savedFormat === undefined) delete process.env.HAR_OUTPUT_FORMAT;
else process.env.HAR_OUTPUT_FORMAT = savedFormat;

// 3. close handles
check("close first handle keeps the file", store.close(h1).freed === false);
check("other handle still works", store.filter(h2, {}).length === 2);
check("close last handle frees the file", store.close(h2).freed === true && store.fileCount === 0);
check("closed handle is unknown", errorOf(() => store.status(h1)) === new UnknownHandleError().message);

// 4. startedDateTime parser
const usAt = (iso: string, extraUs = 0) => Date.parse(iso) * 1000 + extraUs;
check("parse Z with 3 fraction digits", parseStartedUs("2026-01-01T00:00:01.123Z") === usAt("2026-01-01T00:00:01.123Z"));
check("parse 6 fraction digits", parseStartedUs("2026-01-01T00:00:01.123456Z") === usAt("2026-01-01T00:00:01.123Z", 456));
check("parse +02:00 offset", parseStartedUs("2026-01-01T01:00:01.000+02:00") === usAt("2025-12-31T23:00:01.000Z"));
check("parse -05:30 offset", parseStartedUs("2026-01-01T00:00:00-05:30") === usAt("2026-01-01T05:30:00.000Z"));
check("refuse missing value", parseStartedUs(undefined) === null);
check("refuse invalid date", parseStartedUs("2026-02-31T00:00:00Z") === null);
check("refuse missing time zone", parseStartedUs("2026-01-01T00:00:00") === null);

// 5. Safari-style HAR: no _id, entries not in time order
const hs = store.open(SAFARI).handle;
await waitDone(hs);
const safari = store.filter(hs, {});
check(
  "safari: IDs follow time order, ties follow file order, no time is last",
  safari.map((r) => `${r.id}${r.path}`).join(" ") === "0/a 1/b0 2/b 3/b2 4/c 5/none",
  safari.map((r) => `${r.id}${r.path}`).join(" ")
);
check("safari: one entry without a valid time", store.status(hs).entriesWithoutTime === 1);
const sdb = store.ready(hs);
const sbBody = sdb.getBody(sdb.getEntry(2).rowid);
check(
  "safari: postData without encoding is text",
  sbBody.req_body_enc === "text" &&
    Buffer.from(sbBody.req_body ?? new Uint8Array(0)).toString("utf8") === "hello=world"
);
store.close(hs);

// 6. Proxyman-style HAR: string _id in another order than the time order
const hp = store.open(PROXYMAN).handle;
await waitDone(hp);
check(
  "proxyman: _id is ignored, IDs follow time order",
  store.filter(hp, {}).map((r) => `${r.id}${r.path}`).join(" ") === "0/proto 1/first 2/last"
);
const pdb = store.ready(hp);
const ppBody = pdb.getBody(pdb.getEntry(0).rowid);
const ppF1 = (decodeBodyForDisplay(ppBody.req_body ?? new Uint8Array(0), "protobuf", {}).fields ?? []).find(
  (f) => f.field === 1
);
check(
  "proxyman: postData with base64 encoding is decoded",
  ppBody.req_body_enc === "binary" && ppF1?.value.type === "varint" && ppF1.value.value === 42n
);
store.close(hp);

// 7. Guards, stage 1: errors before a handle exists
check("missing path", errorOf(() => store.open(path.join(tmp, "nope.har"))).startsWith("File not found"));
check("folder path", errorOf(() => store.open(tmp)).startsWith("Not a regular file"));
check("text file", errorOf(() => store.open(writeTmp("notes.txt", "hello"))).startsWith("Not a HAR file"));
check("JSON without log", errorOf(() => store.open(writeTmp("other.json", { a: 1 }))).startsWith("Not a HAR file"));
check("empty file", errorOf(() => store.open(writeTmp("empty.har", ""))).startsWith("Not a HAR file"));
check(
  "byte order mark and white space are accepted",
  errorOf(() => store.close(store.open(writeTmp("bom.har", '﻿ \n{ "log" : {"version":"1.2","creator":{"name":"a","version":"1"},"entries":[]}}')).handle)) === ""
);

// 8. Guards, stage 2: errors during indexing
async function stage2(name: string, content: unknown): Promise<string> {
  const { handle } = store.open(writeTmp(name, content));
  const status = await waitDone(handle);
  const err = store.status(handle).error ?? "";
  store.close(handle);
  return status === "error" ? err : `status=${status}`;
}
check("version 1.1 is refused", (await stage2("v11.har", { log: { version: "1.1", creator, entries: [entry("https://x/a")] } })).includes("Only version"));
check("missing version is refused", (await stage2("nov.har", { log: { creator, entries: [] } })).includes("log.version is missing"));
check("missing creator is refused", (await stage2("noc.har", { log: { version: "1.2", entries: [] } })).includes("log.creator"));
check("creator without version is refused", (await stage2("noc2.har", { log: { version: "1.2", creator: { name: "a" }, entries: [] } })).includes("log.creator"));
check("missing entries is refused", (await stage2("noe.har", { log: { version: "1.2", creator } })).includes("log.entries"));
check("entries not an array is refused", (await stage2("noe2.har", { log: { version: "1.2", creator, entries: {} } })).includes("log.entries"));
check("empty entries array is accepted", (await stage2("empty-entries.har", { log: { version: "1.2", creator, entries: [] } })) === "status=ready");

const badJson = writeTmp("bad.har", '{"log":{"version":"1.2","creator":{"name":"a","version":"1"},"entries":[{"request":');
const hb = store.open(badJson).handle;
check("invalid JSON gives status error", (await waitDone(hb)) === "error", store.status(hb).error);
check("query on a failed file reports the error", errorOf(() => store.filter(hb, {})).startsWith("Indexing failed"));
const hb2 = store.open(badJson);
check("open after an error starts a new attempt", hb2.db.status === "creating");
await waitDone(hb2.handle);
store.close(hb);
store.close(hb2.handle);

// 9. Analysis: path templates, summary, endpoints, body shape
check("number is an ID segment", isIdSegment("12345"));
check("UUID is an ID segment", isIdSegment("3f2504e0-4f89-11d3-9a0c-0305e82c3301"));
check("long hex is an ID segment", isIdSegment("507f1f77bcf86cd799439011"));
check("word is not an ID segment", !isIdSegment("users") && !isIdSegment("v1") && !isIdSegment("abc123"));
check(
  "template replaces IDs and drops the query",
  templatePath("/v1/users/42/items/3f2504e0-4f89-11d3-9a0c-0305e82c3301?x=1") ===
    "/v1/users/{id}/items/{id}"
);

const apiEntries = [
  entry("https://api.example.com/v1/users/1", "2026-01-01T00:00:01Z"),
  entry("https://api.example.com/v1/users/2?full=1", "2026-01-01T00:00:02Z"),
  entry("https://api.example.com/v1/users/507f1f77bcf86cd799439011", "2026-01-01T00:00:03Z"),
  entry("https://cdn.example.com/app.js", "2026-01-01T00:00:04Z"),
] as any[];
apiEntries[1].response.status = 404;
apiEntries[3].request.method = "GET";
const body = { user: { id: 1, name: "a", tags: ["x", "y"], meta: null }, items: [{ a: 1 }, { a: 2 }], empty: [] };
apiEntries[0].response.content = { size: 0, mimeType: "application/json", text: JSON.stringify(body) };
const ha = store.open(writeTmp("api.har", { log: { version: "1.2", creator, entries: apiEntries } })).handle;
await waitDone(ha);
const adb = store.ready(ha);
const sum = adb.summary(25);
check("summary entry count and hosts", sum.entryCount === 4 && sum.hostCount === 2 && sum.hosts[0].host === "api.example.com" && sum.hosts[0].count === 3);
check("summary time span", sum.firstStarted === "2026-01-01T00:00:01.000Z" && sum.spanMs === 3000);
check("summary status classes", sum.statusClasses["2xx"] === 3 && sum.statusClasses["4xx"] === 1, JSON.stringify(sum.statusClasses));
const eps = adb.endpoints();
check(
  "endpoints group IDs into one template",
  eps.length === 2 && eps[0].path === "/v1/users/{id}" && eps[0].count === 3 && eps[0].firstId === 0,
  JSON.stringify(eps.map((e) => [e.path, e.count]))
);
check("endpoints count status codes", eps[0].statuses["200"] === 2 && eps[0].statuses["404"] === 1);
check("endpoints are cached", adb.endpoints() === eps);
const shape = jsonShape(body, { maxDepth: 4, maxKeys: 20 }) as any;
check(
  "body shape shows types, not values",
  shape.user.id === "number" && shape.user.name === "string" && shape.user.meta === "null" &&
    shape.user.tags.array === 2 && shape.user.tags.item === "string" &&
    shape.items.item.a === "number" && shape.empty.array === 0,
  JSON.stringify(shape)
);
const limited = jsonShape({ a: 1, b: 2, c: { d: { e: 1 } } }, { maxDepth: 2, maxKeys: 2 }) as any;
check("body shape limits keys", limited["…"] === "1 more keys" && limited.c === undefined, JSON.stringify(limited));
check("body shape limits depth", (jsonShape({ c: { d: { e: 1 } } }, { maxDepth: 2, maxKeys: 20 }) as any).c.d === "object(1 keys)");
store.close(ha);

// 10. Incomplete entries are indexed and counted
const incomplete = entry("https://x/incomplete") as any;
delete incomplete.response.status;
const hi = store.open(writeTmp("incomplete.har", { log: { version: "1.2", creator, entries: [entry("https://x/ok"), incomplete] } })).handle;
await waitDone(hi);
check("incomplete entry is indexed", store.status(hi).entryCount === 2);
check("incomplete entry is counted", store.status(hi).incompleteEntries === 1);
store.close(hi);
check("all files freed", store.fileCount === 0, `n=${store.fileCount}`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n==== CI RESULT: ${pass} passed, ${fail} failed ====`);
store.closeAll();
process.exit(fail === 0 ? 0 : 1);
