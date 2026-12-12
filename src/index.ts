#!/usr/bin/env bun
import fs from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadConfig } from "./config";
import { diffFields, renderDiff } from "./diff";
import { classifyKind, toCurl } from "./har";
import {
  decodeBodyForDisplay,
  decodeMessage,
  renderFields,
  selectPath,
} from "./protobuf";
import { IndexingError, Store } from "./store";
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
  if (err instanceof IndexingError) {
    return json({
      status: "creating",
      message: "正在创建",
      file: err.file,
      dbPath: err.dbPath,
    });
  }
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
  { name: "har-mcp", version: "0.4.20261212" },
  {
    capabilities: { tools: {} },
    instructions:
      "Analyze HAR files with schema-less protobuf/gRPC decoding. Each HAR file uses a sidecar database (<name>.har.db). " +
      "Workflow: call har_index {target: file-or-dir}, then poll har_files until the status is ready; " +
      "while the index is being created, other operations return status=creating. Then use har_filter / har_search to find IDs, " +
      "then har_get_by_id / har_decode_body / har_diff / har_generate_curl by ID. " +
      "har_forget removes the sidecar .har.db file.",
  }
);

server.registerTool(
  "har_files",
  {
    description:
      "List HAR files and their companion .har.db index status in a directory.",
    inputSchema: z.object({
      dir: z.string().describe("Directory to scan *.har files from (e.g. '.' or path)."),
    }),
  },
  async ({ dir }) => {
    try {
      const files = store.scanFiles(dir);
      return json({
        count: files.length,
        files: files.map((f) => ({
          name: f.name,
          path: f.path,
          dbPath: f.dbPath,
          sizeBytes: f.size,
          entryCount: f.entry_count,
          entriesWithoutTime: f.invalid_started,
          status: f.status,
          indexedAt: f.indexed_at,
        })),
      });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_index",
  {
    description:
      "Start background creation of the companion .har.db index for a single .har file or all *.har in a directory. Poll har_files until ready; other operations return creating while it runs.",
    inputSchema: z.object({
      target: z
        .string()
        .describe("A .har file path or a directory containing *.har files."),
      force: z.boolean().optional().describe("Force re-index even if up to date."),
    }),
  },
  async ({ target, force }) => {
    try {
      let results;
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        results = await store.ensureAllIndexed(target, force ?? false);
      } else {
        results = [await store.ensureFileIndexed(target, force ?? false)];
      }
      return json({ indexed: results });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_forget",
  {
    description:
      "Delete the companion .har.db file for a .har file. The HAR file itself is never touched.",
    inputSchema: z.object({
      file: z.string().describe(".har file path to remove the database for."),
    }),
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

server.registerTool(
  "har_filter",
  {
    description:
      "Filter entries in a HAR file and return matching IDs (compact rows, no bodies). Fast even on huge HARs.",
    inputSchema: z.object({
      file: z.string().describe("The .har file path to query."),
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
    }),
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

server.registerTool(
  "har_get_by_id",
  {
    description:
      "Fetch a full entry (headers + body) from a HAR file by its entry ID. Binary bodies are base64; large bodies are previewed unless full:true.",
    inputSchema: z.object({
      file: z.string().describe("The .har file path."),
      id: z.number().describe("Entry ID from har_filter or har_search."),
      part: z.enum(["all", "request", "response", "headers"]).optional(),
      full: z
        .boolean()
        .optional()
        .describe("Return full body without preview truncation."),
    }),
  },
  async ({ file, id, part, full }) => {
    try {
      const { entry, file: f } = await store.resolveEntry(id, file);
      const body = store.getBody(file, entry.rowid);
      const p = part ?? "all";
      const out: Record<string, unknown> = {
        id: entry.id,
        file: f.name,
        path: f.path,
        dbPath: f.dbPath,
        seq: entry.seq,
        method: entry.method,
        url: entry.url,
        status: entry.status,
        statusText: entry.status_text,
        started: entry.started,
        respKind: entry.resp_kind,
      };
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

server.registerTool(
  "har_generate_curl",
  {
    description: "Generate a cURL command for an entry in a HAR file by its entry ID.",
    inputSchema: z.object({
      file: z.string().describe("The .har file path."),
      id: z.number().describe("Entry ID from har_filter or har_search."),
    }),
  },
  async ({ file, id }) => {
    try {
      const { entry } = await store.resolveEntry(id, file);
      const body = store.getBody(file, entry.rowid);
      const curl = toCurl(
        entry.url ?? "",
        entry.method,
        parseHeaders(body.req_headers),
        body.req_body ?? new Uint8Array(0),
        (body.req_body_enc as "text" | "binary") ?? "text"
      );
      return json({ id: entry.id, file, curl });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_decode_body",
  {
    description:
      "Decode an entry body as schema-less protobuf (auto base64/gzip/gRPC). Returns a field tree (text + optional structured). Use path to focus a sub-field, e.g. '1.11'.",
    inputSchema: z.object({
      file: z.string().describe("The .har file path."),
      id: z.number().describe("Entry ID from har_filter or har_search."),
      target: z.enum(["request", "response"]).optional(),
      path: z
        .string()
        .optional()
        .describe("Dotted field-number path to focus, e.g. '1.11'."),
      maxDepth: z.number().optional(),
      full: z
        .boolean()
        .optional()
        .describe("Include the structured field tree in output."),
    }),
  },
  async ({ file, id, target, path, maxDepth, full }) => {
    try {
      const { entry } = await store.resolveEntry(id, file);
      const body = store.getBody(file, entry.rowid);
      const isReq = target === "request";
      const buf = isReq ? body.req_body : body.resp_body;
      const mime = isReq ? entry.req_mime : entry.resp_mime;
      const kind = isReq
        ? classifyKind(mime ?? undefined, buf ?? new Uint8Array(0))
        : (entry.resp_kind ?? classifyKind(mime ?? undefined, buf ?? new Uint8Array(0)));

      const decoded = decodeBodyForDisplay(buf ?? new Uint8Array(0), kind, {
        maxDepth: maxDepth ?? config.decodeMaxDepth,
      });

      const out: Record<string, unknown> = {
        id: entry.id,
        file,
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

server.registerTool(
  "har_diff",
  {
    description:
      "Field-level diff of two decoded protobuf bodies (by entry IDs). Useful for comparing a successful UI request vs a constructed one.",
    inputSchema: z.object({
      file: z.string().describe("The .har file path."),
      idA: z.number(),
      idB: z.number(),
      target: z.enum(["request", "response"]).optional(),
      maxDepth: z.number().optional(),
    }),
  },
  async ({ file, idA, idB, target, maxDepth }) => {
    try {
      const isReq = target === "request";
      const decode = async (id: number): Promise<DecodedField[]> => {
        const { entry } = await store.resolveEntry(id, file);
        const body = store.getBody(file, entry.rowid);
        const buf = isReq ? body.req_body : body.resp_body;
        const kind = isReq
          ? classifyKind(entry.req_mime ?? undefined, buf ?? new Uint8Array(0))
          : (entry.resp_kind ?? "protobuf");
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
        file,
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

server.registerTool(
  "har_search",
  {
    description:
      "Keyword search across url/host/headers (meta, FTS) and optionally decoded text bodies in a HAR file. Returns matching IDs.",
    inputSchema: z.object({
      file: z.string().describe("The .har file path to search."),
      query: z.string(),
      scope: z.enum(["meta", "body", "all"]).optional(),
      limit: z.number().optional(),
    }),
  },
  async ({ file, query, scope, limit }) => {
    try {
      const rows = await store.search(
        file,
        query,
        scope ?? "meta",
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
console.error("har-mcp ready: per-har sidecar db architecture active");
