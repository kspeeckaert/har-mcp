// End-to-end MCP test: starts the server over stdio and calls each tool on the bundled fixtures.
import path from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client } from "@modelcontextprotocol/client";

const ROOT = path.join(import.meta.dir, "..");
const FIXTURE = path.join(ROOT, "tests", "fixtures", "tiny.har");

const transport = new StdioClientTransport({
  command: "bun",
  args: ["run", "src/index.ts"],
  cwd: ROOT,
});
const client = new Client({ name: "mcp-smoke", version: "0.0.0" });
await client.connect(transport);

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
async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "null";
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  return { isError: r.isError, data };
}

const expected = [
  "har_body_shape",
  "har_close",
  "har_decode_body",
  "har_endpoints",
  "har_filter",
  "har_generate_curl",
  "har_get",
  "har_open",
  "har_search",
  "har_status",
  "har_summary",
];
const names = (await client.listTools()).tools.map((t) => t.name).sort();
check("tools registered", names.join(",") === expected.join(","), names.join(","));

const opened = await call("har_open", { path: FIXTURE });
const handle: string = opened.data.handle;
check("har_open returns a handle", !opened.isError && typeof handle === "string");

let status = "creating";
for (let i = 0; i < 200 && status === "creating"; i++) {
  status = (await call("har_status", { handle })).data.status;
  if (status === "creating") await new Promise((r) => setTimeout(r, 10));
}
check("har_status reaches ready", status === "ready");

const summary = await call("har_summary", { handle });
check("har_summary", summary.data.entryCount === 2 && summary.data.hostCount === 1);

const endpoints = await call("har_endpoints", { handle });
check("har_endpoints", endpoints.data.total === 2 && endpoints.data.endpoints[0].host === "api.example.com");

const shape = await call("har_body_shape", { handle, id: 0 });
check("har_body_shape", shape.data.shape?.hello === "string", JSON.stringify(shape.data));

const notJson = await call("har_body_shape", { handle, id: 1 });
check("har_body_shape refuses a protobuf body", notJson.isError === true && /not JSON/.test(notJson.data.error));

const filtered = await call("har_filter", { handle });
check("har_filter returns entries", filtered.data.count === 2);

const searched = await call("har_search", { handle, query: "example" });
check("har_search finds entries", searched.data.count >= 1);

const got = await call("har_get", { handle, id: 0, part: "headers" });
const auth = (h: any) => h.data.request?.headers?.find((x: any) => x.name === "Authorization")?.value;
check("har_get returns headers", Array.isArray(got.data.request?.headers));
check("har_get masks Authorization by default", auth(got) === "Bearer… (33 chars)", auth(got));
const revealed = await call("har_get", { handle, id: 0, part: "headers", reveal: true });
check("har_get reveal:true shows the value", auth(revealed) === "Bearer abcdefghijklmnopqrstuvwxyz");

const curl = await call("har_generate_curl", { handle, id: 0 });
check("har_generate_curl", String(curl.data.curl).startsWith("curl -X GET"));
check(
  "har_generate_curl masks by default and says so",
  !String(curl.data.curl).includes("abcdefghijklmnop") && typeof curl.data.note === "string"
);
const curlRevealed = await call("har_generate_curl", { handle, id: 0, reveal: true });
check(
  "har_generate_curl reveal:true gives the real header",
  String(curlRevealed.data.curl).includes("Bearer abcdefghijklmnopqrstuvwxyz") && !curlRevealed.data.note
);

const decoded = await call("har_decode_body", { handle, id: 1 });
check("har_decode_body decodes protobuf", decoded.data.kind === "protobuf");

const bad = await call("har_filter", { handle, limit: "x" });
check("invalid arguments give an error", bad.isError === true);

const raw: any = await client.callTool({ name: "har_status", arguments: { handle } });
check("JSON output is compact", !String(raw.content?.[0]?.text).includes("\n"));

const closed = await call("har_close", { handle });
check("har_close frees the file", closed.data.freed === true);

const after = await call("har_status", { handle });
check("closed handle is unknown", after.isError === true && /Unknown handle/.test(after.data.error));

await client.close();

// Second server with HAR_OUTPUT_FORMAT=gcf: list tools return GCF tables.
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
const gcfClient = new Client({ name: "mcp-smoke-gcf", version: "0.0.0" });
await gcfClient.connect(
  new StdioClientTransport({
    command: "bun",
    args: ["run", "src/index.ts"],
    cwd: ROOT,
    env: { ...env, HAR_OUTPUT_FORMAT: "gcf" },
  })
);
const text = async (name: string, args: Record<string, unknown>) => {
  const r: any = await gcfClient.callTool({ name, arguments: args });
  return String(r.content?.[0]?.text ?? "");
};
const gHandle = JSON.parse(await text("har_open", { path: FIXTURE })).handle;
for (let i = 0; i < 200; i++) {
  if (JSON.parse(await text("har_status", { handle: gHandle })).status !== "creating") break;
  await new Promise((r) => setTimeout(r, 10));
}
const gFilter = await text("har_filter", { handle: gHandle });
check(
  "gcf: har_filter returns a GCF table",
  gFilter.startsWith("GCF profile=generic") && gFilter.includes("## entries [2]{id,"),
  gFilter.split("\n").slice(0, 3).join(" / ")
);
const gEndpoints = await text("har_endpoints", { handle: gHandle });
check("gcf: har_endpoints returns a GCF table", gEndpoints.includes("## endpoints [2]{"));
const gSummary = await text("har_summary", { handle: gHandle });
check("gcf: other tools stay JSON", JSON.parse(gSummary).entryCount === 2);
await gcfClient.close();

console.log(`\n==== MCP SMOKE RESULT: ${pass} passed, ${fail} failed ====`);
process.exit(fail === 0 ? 0 : 1);
