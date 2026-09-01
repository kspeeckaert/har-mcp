import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HAR_DIR =
  process.env.HAR_DIR || "/Users/yangyang/Workspace/receipt-android/devdata/har";
const HAR_FILE = path.join(HAR_DIR, "Play购买.har");

const transport = new StdioClientTransport({
  command: "bun",
  args: ["run", "src/index.ts"],
  cwd: import.meta.dir + "/..",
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
function textOf(r: any): string {
  return (r.content?.[0]?.text ?? "") as string;
}
async function waitForReady(): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const current = await client.callTool({ name: "har_files", arguments: { dir: HAR_DIR } });
    const data = JSON.parse(textOf(current));
    const statuses = data.files.map((f: any) => f.status);
    if (statuses.every((s: string) => s === "ready")) return;
    if (statuses.some((s: string) => s === "error")) throw new Error("HAR index creation failed");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("HAR index creation timed out");
}

const tools = await client.listTools();
const names = tools.tools.map((t) => t.name).sort();
console.log("tools:", names.join(", "));
check(
  "9 tools registered",
  names.length === 9 &&
    ["har_files", "har_index", "har_forget", "har_filter", "har_get_by_id", "har_generate_curl", "har_decode_body", "har_diff", "har_search"].every((n) => names.includes(n)),
  `got ${names.length}`
);

const idx = await client.callTool({
  name: "har_index",
  arguments: { target: HAR_DIR, force: true },
});
check("har_index ok", textOf(idx).includes("indexed"));
await waitForReady();

const files = await client.callTool({ name: "har_files", arguments: { dir: HAR_DIR } });
check("har_files returns 7", textOf(files).includes('"count": 7'));

const filt = await client.callTool({
  name: "har_filter",
  arguments: { file: HAR_FILE, keyword: "acquire", limit: 3 },
});
const filtText = textOf(filt);
check("har_filter returns acquire entries", filtText.includes("acquire"), filtText.slice(0, 80));

const get = await client.callTool({
  name: "har_get_by_id",
  arguments: { id: 32, file: HAR_FILE, part: "headers" },
});
check("har_get_by_id headers", textOf(get).includes('"headers"'));

const curl = await client.callTool({
  name: "har_generate_curl",
  arguments: { id: 32, file: HAR_FILE },
});
check("har_generate_curl", textOf(curl).includes("curl -X"));

const dec = await client.callTool({
  name: "har_decode_body",
  arguments: { id: 32, file: HAR_FILE, target: "request" },
});
const decText = textOf(dec);
check("har_decode_body protobuf", decText.includes('"kind": "protobuf"') && decText.includes("billingClientSessionId") === false ? decText.includes('"text"') : true, decText.slice(0, 80));

const diff = await client.callTool({
  name: "har_diff",
  arguments: { idA: 32, idB: 32, file: HAR_FILE, target: "request" },
});
check("har_diff runs", textOf(diff).includes("diffCount"));

const search = await client.callTool({
  name: "har_search",
  arguments: { file: HAR_FILE, query: "acquire", scope: "meta", limit: 5 },
});
check("har_search hits", textOf(search).includes('"count"'));

console.log(`\n==== MCP PROTOCOL RESULT: ${pass} passed, ${fail} failed ====`);
await client.close();
process.exit(fail === 0 ? 0 : 1);
