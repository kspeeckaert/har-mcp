# har-mcp

har-mcp is an MCP server that reads large HAR files and returns small, targeted results to an AI agent. A HAR file is the HTTP Archive format that browsers and proxies export. The agent asks for an overview, a filtered list or one entry, and the full file never enters its context.

This repository is a fork of [yynag/har-mcp](https://github.com/yynag/har-mcp) by its original author.

This fork reads HAR 1.2 files from any capture tool, keeps the index in memory, and masks secret headers by default.

## Features

- The server streams the HAR file into an in-memory SQLite database. It does not load the whole file as one JSON document.
- Lists and searches return compact rows with entry IDs. They never return bodies.
- Results are compact JSON. As an option, the list tools return GCF tables, which use about 40% fewer tokens for long lists.
- A large body returns a preview of 8 KB by default. The agent can ask for the full body.
- The server decodes protobuf and gRPC bodies without a `.proto` file.
- Summary and endpoint tools give an overview of a capture in one call.
- The values of `Authorization`, `Cookie` and other secret headers are masked unless the agent asks for them.

## Requirements

- Bun 1.4.5 or later. The server uses the built-in `bun:sqlite` module, so it has no native dependencies.
- HAR files with `log.version` `"1.2"`.

## Installation

1. Install Bun from [bun.com](https://bun.com).
2. Clone the repository: `git clone https://github.com/kspeeckaert/har-mcp.git`.
3. In the folder `har-mcp`, run `bun install`.

The CI workflow also builds a single file, `dist/index.js`, and attaches it to each release on a `v*` tag. To use that file, download it from the Releases page and run it with `bun /path/to/index.js`.

## MCP client configuration

The server uses the stdio transport. Use an absolute path to `src/index.ts`.

For Claude Desktop, Cursor and most other clients (`claude_desktop_config.json` or `mcp.json`):

```json
{
  "mcpServers": {
    "har": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/har-mcp/src/index.ts"]
    }
  }
}
```

For opencode (`opencode.jsonc`), see [examples/opencode.jsonc](examples/opencode.jsonc).

If you run the server behind mcpproxy, all clients of mcpproxy share one server process. They also share the loaded files.

## How to use

1. Call `har_open` with the path of a `.har` file. You get a handle. The server indexes the file in the background.
2. Call `har_status` with the handle until the status is `ready`.
3. Call `har_summary` and `har_endpoints` for an overview.
4. Call `har_filter` or `har_search` to find entry IDs.
5. Call `har_get`, `har_body_shape`, `har_decode_body` or `har_generate_curl` with an entry ID.
6. When you no longer need the file, call `har_close` with the handle.

[examples/workflow.md](examples/workflow.md) shows a session with example output.

## Tools

| Tool | Arguments | Result |
|---|---|---|
| `har_open` | `path` | A handle. Indexing runs in the background. |
| `har_status` | `handle` | `creating`, `ready`, or `error` with the reason. Also the entry count, the file size and counts of incomplete entries. |
| `har_close` | `handle` | Releases the handle. If no handles remain for the file, the server frees the memory. |
| `har_summary` | `handle`, `hostLimit` | Entry count, time span, top hosts, methods, status classes and body kinds |
| `har_endpoints` | `handle`, `host`, `method`, `limit`, `offset` | Endpoints grouped by method, host and path template, with counts and status codes |
| `har_filter` | `handle`, `host`, `method`, `mime`, `status`, `kind`, `keyword`, `limit`, `offset` | Compact rows with entry IDs, no bodies |
| `har_search` | `handle`, `query`, `scope`, `limit` | Compact rows with entry IDs. The scope `meta` searches URLs, hosts and headers. The scope `body` searches text and JSON bodies. |
| `har_get` | `handle`, `id`, `part`, `full`, `reveal` | Headers and body of one entry |
| `har_body_shape` | `handle`, `id`, `target`, `maxDepth`, `maxKeys` | Key names and value types of a JSON body, not the values |
| `har_decode_body` | `handle`, `id`, `target`, `path`, `maxDepth`, `full` | Decoded protobuf fields. The argument `path` selects a sub-field, for example `1.11`. |
| `har_generate_curl` | `handle`, `id`, `reveal` | A cURL command for one entry |

## Handles

A handle is a random identifier that `har_open` returns. All tools except `har_open` take a handle, not a path.

Each call to `har_open` returns a new handle. If the file is already loaded, the new handle uses the same index, and the server does not parse the file again. Two different paths to the same file also share one index.

The index lives in the memory of the server process. If the process restarts, all handles become unknown. The tools then tell the agent to call `har_open` again.

## Entry IDs

An entry ID is the position of the entry after a sort by `startedDateTime`. The first ID is 0. The sort uses the time to the microsecond. Two entries with the same time keep their order in the file. Entries without a valid time come last.

The HAR specification prefers files that are already sorted by `startedDateTime`. For most files, the entry ID is therefore the same as the position in `log.entries`.

The server does not read custom fields such as `_id`. Each capture tool writes its own custom fields, and the specification says that a parser must ignore custom fields from other tools.

## Supported HAR files

`har_open` refuses a path at once in these cases:

- The path does not exist.
- The path is not a regular file. Folders, devices and pipes are refused.
- The file does not start with a `log` object.

During indexing, the status becomes `error` in these cases:

- `log.version` is not `"1.2"`.
- `log.creator` is not an object with the strings `name` and `version`.
- `log.entries` is missing or is not an array.
- The file is not valid JSON.

The server indexes entries that have no method, URL or status, and `har_status` shows how many there are.

`request.postData.encoding` is not part of the HAR 1.2 specification, but some tools write it for binary request bodies. If the value is `"base64"`, the server decodes the request body from base64. Otherwise the server reads it as text.

## Secret headers

By default, `har_get` and `har_generate_curl` mask the values of these headers: `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key` and `X-Auth-Token`. A masked value shows the first 6 characters and the length, for example `Bearer… (812 chars)`. A value of 12 characters or fewer shows only the length.

To see the real values, set the argument `reveal` to `true`. A masked cURL command does not run, so `har_generate_curl` then adds a note.

`har_search` with the scope `meta` searches the full header values, but it returns only entry IDs.

## Configuration

| Variable or flag | Description | Default |
|---|---|---|
| `HAR_PREVIEW_BYTES` or `--preview-bytes` | Size of a body preview in bytes | `8192` |
| `HAR_DECODE_MAX_DEPTH` | Maximum nesting depth for protobuf decoding | `12` |
| `HAR_FILTER_LIMIT` | Default number of rows for `har_filter` and `har_search` | `100` |
| `HAR_REDACT_HEADERS` | Comma-separated names of the headers to mask. If the variable is not set, the server uses the default list. If it is empty, the server masks nothing. | See [Secret headers](#secret-headers) |
| `HAR_OUTPUT_FORMAT` | Format of `har_filter`, `har_search` and `har_endpoints`: `json` or `gcf`. See [Output format](#output-format). | `json` |

## Output format

All tools return compact JSON, without indentation.

If you set `HAR_OUTPUT_FORMAT` to `gcf`, the list tools `har_filter`, `har_search` and `har_endpoints` return [GCF](https://github.com/blackwell-systems/gcf-typescript) text. GCF writes a list of rows as one header line with the field names and one line for each row, with `|` between the values. The other tools stay JSON.

```
GCF profile=generic
count=2
## entries [2]{id,seq,method,host,path,status,respSize,respKind,respMime}
0|0|GET|api.example.com|/foo?q=1|200|17|json|application/json
1|1|POST|api.example.com|/bar|200|6|protobuf|application/protobuf
```

On a list of 100 rows from `har_filter`, GCF used about 40% fewer tokens than compact JSON. On short results, the two formats are about the same size.

The server uses only the GCF encoding for single results. It does not use the GCF session or delta features, because these need state for each client.

If mcpproxy also compacts the JSON results of servers, keep `HAR_OUTPUT_FORMAT` at `json`. mcpproxy cannot change GCF text.

## How it works

The server reads the HAR file as a stream with `stream-json`. It writes each entry into an in-memory SQLite database with these tables:

- `entries`: indexed metadata for each entry, such as method, host, path, status, body kind and sizes. Filters read only this table.
- `bodies`: headers and full bodies. The server reads a body only by entry.
- `entries_fts`: a full-text index of URLs, hosts, paths and headers for `har_search`.

The server classifies each body by its first bytes, because `mimeType` is often missing or wrong. The kinds are gzip, gRPC, protobuf, image, JSON, text and binary.

The protobuf decoder reads the wire format without a schema. If a length-delimited value is valid UTF-8, the decoder shows it as a string. Otherwise it tries to decode the value as a nested message, and then shows it as hexadecimal bytes. For gRPC bodies, the decoder removes the 5-byte frame header. Limits on depth, field count and string length keep the output small.

HAR files do not change after the capture tool writes them. The server therefore computes the endpoint list once for each file.

## Limits

The index uses about two times the size of the HAR file in memory. These are measurements on generated files, on Linux arm64 with Bun 1.4.5:

| HAR size | Entries | Index time | Memory |
|---|---|---|---|
| 198 MB | 60,000 | 3.5 s | 462 MB |
| 825 MB | 250,000 | 14.4 s | 1,640 MB |

Bun runs JavaScript on one thread. At the end of indexing, the server sorts the entries in one step, and during that step it does not answer other requests. This step took 595 ms for 250,000 entries.

## Development

Use these commands in the root of the repository:

```bash
bun install
bun run typecheck     # tsc --noEmit
bun run test:ci       # store, guards, IDs, masking and analysis tests on the bundled fixtures
bun run smoke:mcp     # end-to-end test of all tools over stdio
bun run build:js      # bundle to dist/index.js
bun run build         # standalone binary
```

The CI workflow (`.github/workflows/build.yml`) runs `typecheck`, `test:ci` and `smoke:mcp`, builds `dist/index.js`, and attaches it to a release on `v*` tags.

## License

MIT. See [LICENSE](LICENSE).
