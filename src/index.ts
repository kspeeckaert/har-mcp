#!/usr/bin/env bun
import { encodeGeneric } from "@blackwell-systems/gcf";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { jsonShape } from "./analysis";
import { loadConfig } from "./config";
import { classifyKind, toCurl } from "./har";
import { decodeBodyForDisplay, renderFields, selectPath } from "./protobuf";
import { hasRedactable, redactHeaders } from "./redact";
import { IndexingError, Store } from "./store";
import type { DecodedField } from "./types";

const config = loadConfig();
const store = new Store(config);

function replacer(_key: string, value: any) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `[${value.length} bytes]`;
  return value;
}

/** Compact JSON (no indentation) keeps tool results small in the agent's context. */
function json(result: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, replacer) }],
    isError,
  };
}

/**
 * Result of a list tool. With HAR_OUTPUT_FORMAT=gcf, the rows are written as a GCF table:
 * one header line with the field names and one line for each row.
 */
function list(result: Record<string, unknown>) {
  if (config.outputFormat !== "gcf") return json(result);
  return {
    content: [{ type: "text" as const, text: encodeGeneric(result) }],
    isError: false,
  };
}

function errorJson(err: unknown) {
  if (err instanceof IndexingError) {
    return json({ status: "creating", message: err.message });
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

/** Headers of an entry, with secret values masked unless reveal is true. */
function headersOut(s: string | null, reveal: boolean): Array<{ name: string; value: string }> {
  const headers = parseHeaders(s);
  return reveal ? headers : redactHeaders(headers, config.redactHeaders);
}

const handleArg = z.string().describe("Handle from har_open.");
const idArg = z.number().describe("Entry ID from har_filter or har_search.");
const revealArg = z
  .boolean()
  .optional()
  .describe(
    "Show secret header values (Authorization, Cookie and similar) unmasked. Default false."
  );

const server = new McpServer(
  { name: "har-mcp", version: "0.9.20261212" },
  {
    capabilities: { tools: {} },
    instructions:
      "Analyze HAR 1.2 files with schema-less protobuf/gRPC decoding. " +
      "Call har_open with the path of a .har file. It returns a handle and indexes the file in memory, in the background. " +
      "Call har_status with the handle until the status is ready. " +
      "Start with har_summary and har_endpoints for an overview. " +
      "Then use har_filter or har_search to find entry IDs, and har_get, har_body_shape, har_decode_body or har_generate_curl to read an entry. " +
      "Entry IDs start at 0 and follow the order of startedDateTime. " +
      "Call har_close when you no longer need the file. " +
      "If a tool reports an unknown handle, the server restarted: call har_open again.",
  }
);

server.registerTool(
  "har_open",
  {
    description:
      "Open a HAR 1.2 file by path. Returns a handle for the other tools. The file is indexed in memory, in the background; call har_status until the status is ready.",
    inputSchema: z.object({
      path: z.string().describe("Path of the .har file."),
    }),
  },
  async ({ path }) => {
    try {
      const { handle, db } = store.open(path);
      return json({ handle, path: db.realPath, status: db.status, sizeBytes: db.sizeBytes });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_status",
  {
    description:
      "Status of an opened HAR file: creating, ready, or error with the reason. Also the entry count and counts of entries without a valid time or without a method, URL or status.",
    inputSchema: z.object({ handle: handleArg }),
  },
  async ({ handle }) => {
    try {
      return json(store.status(handle));
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_close",
  {
    description:
      "Release a handle. The server frees the memory of the file when no handles remain for it.",
    inputSchema: z.object({ handle: handleArg }),
  },
  async ({ handle }) => {
    try {
      return json({ closed: handle, ...store.close(handle) });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_filter",
  {
    description:
      "Filter the entries of an opened HAR file. Returns compact rows with entry IDs, no bodies, in ID order.",
    inputSchema: z.object({
      handle: handleArg,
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
  async ({ handle, ...params }) => {
    try {
      const rows = store.filter(handle, params);
      return list({ count: rows.length, entries: rows });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_search",
  {
    description:
      "Keyword search in an opened HAR file: url/host/headers (meta) and optionally text and JSON bodies. Returns compact rows with entry IDs.",
    inputSchema: z.object({
      handle: handleArg,
      query: z.string(),
      scope: z.enum(["meta", "body", "all"]).optional(),
      limit: z.number().optional(),
    }),
  },
  async ({ handle, query, scope, limit }) => {
    try {
      const rows = store.search(handle, query, scope ?? "meta", limit ?? config.filterLimit);
      return list({ count: rows.length, entries: rows });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_summary",
  {
    description:
      "Overview of an opened HAR file: entry count, time span, hosts with counts, methods, status classes and body kinds.",
    inputSchema: z.object({
      handle: handleArg,
      hostLimit: z.number().optional().describe("Maximum number of hosts to list. Default 25."),
    }),
  },
  async ({ handle, hostLimit }) => {
    try {
      return json(store.ready(handle).summary(hostLimit ?? 25));
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_endpoints",
  {
    description:
      "Unique endpoints: method, host and path template with counts and status codes. Path segments that are numbers, UUIDs or long hexadecimal strings become {id}; query strings are left out. Sorted by count. firstId is an entry ID for har_get.",
    inputSchema: z.object({
      handle: handleArg,
      host: z.string().optional().describe("Substring match on the host."),
      method: z.string().optional(),
      limit: z.number().optional().describe("Default 100."),
      offset: z.number().optional(),
    }),
  },
  async ({ handle, host, method, limit, offset }) => {
    try {
      let all = store.ready(handle).endpoints();
      if (host) all = all.filter((e) => e.host.includes(host));
      if (method) all = all.filter((e) => e.method === method.toUpperCase());
      const start = offset ?? 0;
      const rows = all.slice(start, start + (limit ?? 100));
      return list({ total: all.length, count: rows.length, offset: start, endpoints: rows });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_body_shape",
  {
    description:
      "Structure of one JSON body: key names and value types, not values. Arrays show their length and the shape of the first item.",
    inputSchema: z.object({
      handle: handleArg,
      id: idArg,
      target: z.enum(["request", "response"]).optional().describe("Default response."),
      maxDepth: z.number().optional().describe("Default 4."),
      maxKeys: z.number().optional().describe("Keys shown for each object. Default 20."),
    }),
  },
  async ({ handle, id, target, maxDepth, maxKeys }) => {
    try {
      const db = store.ready(handle);
      const entry = db.getEntry(id);
      const body = db.getBody(entry.rowid);
      const isReq = target === "request";
      const buf = isReq ? body.req_body : body.resp_body;
      if (!buf || buf.length === 0) {
        return json({ error: `The ${isReq ? "request" : "response"} body is empty.` }, true);
      }
      let value: unknown;
      try {
        value = JSON.parse(Buffer.from(buf).toString("utf8"));
      } catch {
        const kind = isReq ? classifyKind(entry.req_mime ?? undefined, buf) : entry.resp_kind;
        return json(
          {
            error: `The body is not JSON (kind: ${kind}). Use har_decode_body for protobuf or har_get for text.`,
          },
          true
        );
      }
      return json({
        id: entry.id,
        target: isReq ? "request" : "response",
        sizeBytes: buf.length,
        shape: jsonShape(value, { maxDepth: maxDepth ?? 4, maxKeys: maxKeys ?? 20 }),
      });
    } catch (e) {
      return errorJson(e);
    }
  }
);

server.registerTool(
  "har_get",
  {
    description:
      "Headers and body of one entry. Binary bodies are base64. Large bodies are previewed unless full:true. Secret header values are masked unless reveal:true.",
    inputSchema: z.object({
      handle: handleArg,
      id: idArg,
      part: z.enum(["all", "request", "response", "headers"]).optional(),
      full: z.boolean().optional().describe("Return full body without preview truncation."),
      reveal: revealArg,
    }),
  },
  async ({ handle, id, part, full, reveal }) => {
    try {
      const db = store.ready(handle);
      const entry = db.getEntry(id);
      const body = db.getBody(entry.rowid);
      const p = part ?? "all";
      const out: Record<string, unknown> = {
        id: entry.id,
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
          headers: headersOut(body.req_headers, reveal ?? false),
          mime: entry.req_mime,
          body:
            p === "headers"
              ? undefined
              : formatBody(body.req_body, body.req_body_enc, full ?? false),
        };
      }
      if (p === "all" || p === "headers" || p === "response") {
        out.response = {
          headers: headersOut(body.resp_headers, reveal ?? false),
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
    description:
      "Generate a cURL command for one entry. Secret header values are masked unless reveal:true; a masked command does not run as is.",
    inputSchema: z.object({ handle: handleArg, id: idArg, reveal: revealArg }),
  },
  async ({ handle, id, reveal }) => {
    try {
      const db = store.ready(handle);
      const entry = db.getEntry(id);
      const body = db.getBody(entry.rowid);
      const headers = parseHeaders(body.req_headers);
      const masked = !reveal && hasRedactable(headers, config.redactHeaders);
      const curl = toCurl(
        entry.url ?? "",
        entry.method,
        masked ? redactHeaders(headers, config.redactHeaders) : headers,
        body.req_body ?? new Uint8Array(0),
        (body.req_body_enc as "text" | "binary") ?? "text"
      );
      return json({
        id: entry.id,
        curl,
        ...(masked
          ? { note: "Secret header values are masked. Use reveal:true for a command that runs." }
          : {}),
      });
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
      handle: handleArg,
      id: idArg,
      target: z.enum(["request", "response"]).optional(),
      path: z
        .string()
        .optional()
        .describe("Dotted field-number path to focus, e.g. '1.11'."),
      maxDepth: z.number().optional(),
      full: z.boolean().optional().describe("Include the structured field tree in output."),
    }),
  },
  async ({ handle, id, target, path, maxDepth, full }) => {
    try {
      const db = store.ready(handle);
      const entry = db.getEntry(id);
      const body = db.getBody(entry.rowid);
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

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("har-mcp ready: in-memory index, handle-based tools");
