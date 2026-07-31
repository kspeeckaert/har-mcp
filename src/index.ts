#!/usr/bin/env bun
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config";
import { diffFields, renderDiff } from "./diff";
import { classifyKind, toCurl } from "./har";
import { decodeBodyForDisplay, decodeMessage, renderFields, selectPath } from "./protobuf";
import { Store } from "./store";
import type { DecodedField } from "./types";

const config = loadConfig();
const store = new Store(config);

function replacer(_key: string, value: any) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `[${value.length} bytes]`;
  return value;
}

function json(result: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, replacer, 2) }],
    isError,
  };
}

function errorJson(err: unknown) {
  return json({ error: err instanceof Error ? err.message : String(err) }, true);
}

function formatBody(
  buf: Uint8Array | null,
  enc: string | null,
  full: boolean
): Record<string, unknown> {
  if (!buf || buf.length === 0) {
    return { size: 0, encoding: enc ?? "text", content: "" };
  }
  const truncated = !full && buf.length > config.previewBytes;
  const slice = truncated ? buf.subarray(0, config.previewBytes) : buf;
  const content =
    enc === "binary"
      ? Buffer.from(slice).toString("base64")
      : Buffer.from(slice).toString("utf8");
  const out: Record<string, unknown> = {
    size: buf.length,
    encoding: enc ?? "text",
    truncated,
    content,
  };
  if (truncated) {
    out.note = `showing ${config.previewBytes}/${buf.length} bytes; use full:true or har_decode_body for structured access`;
  }
  return out;
}

function parseHeaders(s: string | null): Array<{ name: string; value: string }> {
  if (!s) return [];
  try {
    return JSON.parse(s);
  } catch {
    return [];
  }
}

const server = new McpServer(
  { name: "har-mcp", version: "0.2.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "Analyze HAR files with schema-less protobuf/gRPC decoding. Tools accept arbitrary .har paths. " +
      "Workflow: har_index {target: file-or-dir} to load, har_filter / har_search to find IDs, " +
      "then har_get_by_id / har_decode_body / har_diff / har_generate_curl by ID. " +
      "har_forget drops a file's index; missing files are auto-pruned.",
  }
);

server.tool(
  "har_files",
  "List indexed HAR files (the registry). Optionally scan a directory first to register its *.har. Auto-prunes indices whose file no longer exists.",
  {
    dir: z
      .string()
      .optional()
      .describe("Directory to scan and register *.har from before listing."),
  },
  async ({ dir }) => {
    try {
      if (dir) store.scanFiles(dir);
      const pruned = store.pruneMissing();
      const files = store.listFiles().map((f) => ({
        name: f.name,
        path: f.path,
        sizeBytes: f.size,
        entryCount: f.entry_count,
        status: f.status,
        indexedAt: f.indexed_at,
      }));
      return json({
        dbPath: config.dbPath,
        prunedMissing: pruned,
        count: files.length,
        files,
      });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_index",
  "Build or rebuild the index. target may be a single .har file, a directory (indexes all *.har in it), or omitted (re-check all registered files). Streaming; handles 100MB+.",
  {
    target: z
      .string()
      .optional()
      .describe("A .har file path or a directory; omit to re-check all registered files."),
    force: z.boolean().optional().describe("Force re-index even if up to date."),
  },
  async ({ target, force }) => {
    try {
      let results;
      if (target) {
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          store.scanFiles(target);
          results = await store.ensureAllIndexed(force ?? false);
        } else {
          results = [await store.ensureFileIndexed(target, force ?? false)];
        }
      } else {
        results = await store.ensureAllIndexed(force ?? false);
      }
      return json({ indexed: results });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_forget",
  "Drop a file's index (by path or registered name) and reclaim disk space. The HAR file itself is never touched.",
  {
    file: z.string().describe("HAR path or registered name to forget."),
  },
  async ({ file }) => {
    try {
      const r = store.forgetFile(file);
      return json({ forgotten: r });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_filter",
  "Filter entries and return matching IDs (compact rows, no bodies). Fast even on huge HARs. file accepts an arbitrary .har path (auto-indexed) or a registered name.",
  {
    file: z.string().optional(),
    host: z.string().optional(),
    method: z.string().optional(),
    mime: z.string().optional(),
    status: z.number().optional(),
    kind: z
      .enum(["empty", "text", "json", "protobuf", "grpc", "gzip", "image", "binary"])
      .optional(),
    keyword: z.string().optional().describe("Substring match on url/host/path."),
    limit: z.number().optional(),
    offset: z.number().optional(),
  },
  async (args) => {
    try {
      const rows = await store.filter(args);
      return json({ count: rows.length, entries: rows });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_get_by_id",
  "Fetch a full entry (headers + body) by its Reqable ID. Binary bodies are base64; large bodies are previewed unless full:true.",
  {
    id: z.number().describe("Reqable _id of the entry."),
    file: z
      .string()
      .optional()
      .describe("HAR path or name to disambiguate when an id exists in multiple files."),
    part: z.enum(["all", "request", "response", "headers"]).optional(),
    full: z.boolean().optional().describe("Return full body without preview truncation."),
  },
  async ({ id, file, part, full }) => {
    try {
      const { entry, file: f, ambiguous } = await store.resolveEntry(id, file);
      const body = store.getBody(entry.rowid);
      const p = part ?? "all";
      const out: Record<string, unknown> = {
        id: entry.rid,
        uid: entry.uid,
        file: f.name,
        path: f.path,
        seq: entry.seq,
        method: entry.method,
        url: entry.url,
        status: entry.status,
        statusText: entry.status_text,
        started: entry.started,
        app: entry.app,
        respKind: entry.resp_kind,
      };
      if (ambiguous) {
        out._note = `id ${id} exists in multiple files: ${ambiguous.join(", ")}; used ${f.name}. Pass file: to disambiguate.`;
      }
      if (p === "all" || p === "headers" || p === "request") {
        out.request = {
          headers: parseHeaders(body.req_headers),
          mime: entry.req_mime,
          body:
            p === "headers"
              ? undefined
              : formatBody(body.req_body, body.req_body_enc, full ?? false),
        };
      }
      if (p === "all" || p === "headers" || p === "response") {
        out.response = {
          headers: parseHeaders(body.resp_headers),
          mime: entry.resp_mime,
          body:
            p === "headers"
              ? undefined
              : formatBody(body.resp_body, body.resp_body_enc, full ?? false),
        };
      }
      return json(out);
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_generate_curl",
  "Generate a cURL command for an entry by its Reqable ID.",
  {
    id: z.number(),
    file: z.string().optional(),
  },
  async ({ id, file }) => {
    try {
      const { entry, ambiguous } = await store.resolveEntry(id, file);
      const body = store.getBody(entry.rowid);
      const curl = toCurl(
        entry.url ?? "",
        entry.method,
        parseHeaders(body.req_headers),
        body.req_body ?? new Uint8Array(0),
        (body.req_body_enc as "text" | "binary") ?? "text"
      );
      const out: Record<string, unknown> = { id: entry.rid, curl };
      if (ambiguous) out._note = `id present in: ${ambiguous.join(", ")}`;
      return json(out);
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_decode_body",
  "Decode an entry body as schema-less protobuf (auto base64/gzip/gRPC). Returns a field tree (text + optional structured). Use path to focus a sub-field, e.g. '1.11'.",
  {
    id: z.number(),
    file: z.string().optional(),
    target: z.enum(["request", "response"]).optional(),
    path: z.string().optional().describe("Dotted field-number path to focus, e.g. '1.11'."),
    maxDepth: z.number().optional(),
    full: z.boolean().optional().describe("Include the structured field tree in output."),
  },
  async ({ id, file, target, path, maxDepth, full }) => {
    try {
      const { entry } = await store.resolveEntry(id, file);
      const body = store.getBody(entry.rowid);
      const isReq = target === "request";
      const buf = isReq ? body.req_body : body.resp_body;
      const mime = isReq ? entry.req_mime : entry.resp_mime;
      const kind = isReq
        ? classifyKind(mime ?? undefined, buf ?? new Uint8Array(0))
        : entry.resp_kind ?? classifyKind(mime ?? undefined, buf ?? new Uint8Array(0));

      const decoded = decodeBodyForDisplay(buf ?? new Uint8Array(0), kind, {
        maxDepth: maxDepth ?? config.decodeMaxDepth,
      });

      const out: Record<string, unknown> = {
        id: entry.rid,
        target: isReq ? "request" : "response",
        kind: decoded.kind,
        sizeBytes: buf?.length ?? 0,
        note: decoded.note,
      };

      const fields: DecodedField[] | undefined = decoded.fields ?? decoded.frames?.[0];
      if (path && fields) {
        const sel = selectPath(fields, path);
        if (sel === null) {
          out.error = `path '${path}' not found`;
        } else if (Array.isArray(sel)) {
          out.path = path;
          out.text = renderFields(sel, 0);
          if (full) out.fields = sel;
          return json(out);
        } else {
          out.path = path;
          out.text = JSON.stringify(sel, replacer, 2);
          out.value = sel;
          return json(out);
        }
      }

      out.text = decoded.text;
      if (full) {
        out.fields = decoded.fields;
        out.frames = decoded.frames;
      }
      return json(out);
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_diff",
  "Field-level diff of two decoded protobuf bodies (by Reqable IDs). Useful for comparing a successful UI request vs a constructed one.",
  {
    idA: z.number(),
    idB: z.number(),
    file: z.string().optional(),
    target: z.enum(["request", "response"]).optional(),
    maxDepth: z.number().optional(),
  },
  async ({ idA, idB, file, target, maxDepth }) => {
    try {
      const isReq = target === "request";
      const decode = async (id: number): Promise<DecodedField[]> => {
        const { entry } = await store.resolveEntry(id, file);
        const body = store.getBody(entry.rowid);
        const buf = isReq ? body.req_body : body.resp_body;
        const kind = isReq
          ? classifyKind(entry.req_mime ?? undefined, buf ?? new Uint8Array(0))
          : entry.resp_kind ?? "protobuf";
        const d = decodeBodyForDisplay(buf ?? new Uint8Array(0), kind, {
          maxDepth: maxDepth ?? config.decodeMaxDepth,
        });
        if (d.frames && d.frames.length > 0) return d.frames[0];
        return (
          d.fields ??
          decodeMessage(buf ?? new Uint8Array(0), {
            maxDepth: maxDepth ?? config.decodeMaxDepth,
          })
        );
      };
      const fa = await decode(idA);
      const fb = await decode(idB);
      const lines = diffFields(fa, fb);
      return json({
        idA,
        idB,
        target: isReq ? "request" : "response",
        diffCount: lines.length,
        text: renderDiff(lines),
        lines,
      });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.tool(
  "har_search",
  "Keyword search across url/host/headers (meta, FTS) and optionally decoded text bodies. Returns matching IDs. file accepts an arbitrary .har path or registered name.",
  {
    query: z.string(),
    scope: z.enum(["meta", "body", "all"]).optional(),
    file: z.string().optional(),
    limit: z.number().optional(),
  },
  async ({ query, scope, file, limit }) => {
    try {
      const rows = await store.search(
        query,
        scope ?? "meta",
        file,
        limit ?? config.filterLimit
      );
      return json({ count: rows.length, entries: rows });
    } catch (e) {
      return errorJson(e);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`har-mcp ready: db=${config.dbPath}`);
