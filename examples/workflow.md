# Example workflow

A typical agent session against a directory of HAR captures. Output below is illustrative (synthetic values).

## 1. See what's loaded

```
> har_files
{
  "harDir": "/data/har",
  "count": 2,
  "files": [
    { "name": "checkout.har", "sizeBytes": 14285217, "entryCount": 385, "status": "ready" },
    { "name": "retry.har",    "sizeBytes": 88575,    "entryCount": 5,   "status": "ready" }
  ]
}
```

## 2. Find the requests you care about (returns IDs, no bodies)

```
> har_filter { "keyword": "acquire", "limit": 5 }
{
  "count": 5,
  "entries": [
    { "id": 254, "file": "checkout.har", "method": "POST", "host": "play-fe.googleapis.com",
      "path": "/fdfe/ees/acquire?theme=2", "status": 200, "respSize": 14089, "respKind": "protobuf" }
  ]
}
```

## 3. Decode a protobuf body (no .proto needed)

```
> har_decode_body { "id": 254, "target": "request" }
{
  "id": 254,
  "target": "request",
  "kind": "protobuf",
  "sizeBytes": 15234,
  "text": "1 {\n  1: \"subs:com.example.app:premium\"\n  2: 15\n}\n2 {\n  7 {\n    1: \"billingClientSessionId\"\n    4: 1725042322105543278\n  }\n}"
}
```

Focus a sub-field by dotted field-number path:

```
> har_decode_body { "id": 254, "target": "request", "path": "2.7" }
```

## 4. Diff a working request vs. a constructed one

```
> har_diff { "idA": 3, "idB": 947, "target": "request" }
{
  "diffCount": 3,
  "text": "+ 20.4 = 1725042322105543278\n- 22 = 987654321\n~ 5.1: \"A\" -> \"B\""
}
```

## 5. Reproduce a request as cURL

```
> har_generate_curl { "id": 3 }
{
  "id": 3,
  "curl": "curl -X POST 'https://play-fe.googleapis.com/fdfe/ees/acquire?theme=2' \\\n  -H 'authorization: Bearer <redacted>' \\\n  -H 'content-type: application/x-protobuf'"
}
```

## Notes

- IDs are Reqable's `_id`. If an id exists in multiple files, pass `file` to disambiguate.
- Large bodies return a sized preview; use `full:true` for the whole payload, or `har_decode_body` for structured access.
- The index DB is a rebuildable cache; the HAR files are the source of truth.
