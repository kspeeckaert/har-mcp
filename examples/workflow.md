# Example workflow

This is a typical agent session with one HAR file. The output is an example with made-up values.

## 1. Open the file

```
> har_open { "path": "/data/har/checkout.har" }
{
  "handle": "6f1c2a7e-3b0d-4c55-9a43-0e2f5d1b8c90",
  "path": "/data/har/checkout.har",
  "status": "creating",
  "sizeBytes": 14285217
}
```

Call `har_status` with the handle until the status is `ready`:

```
> har_status { "handle": "6f1c2a7e-3b0d-4c55-9a43-0e2f5d1b8c90" }
{
  "status": "ready",
  "sizeBytes": 14285217,
  "entryCount": 385,
  "entriesWithoutTime": 0,
  "incompleteEntries": 0,
  "indexMs": 420
}
```

The next steps use `"handle": "6f1c…"` as a short form of the full handle.

## 2. Get an overview

```
> har_summary { "handle": "6f1c…" }
{
  "entryCount": 385,
  "firstStarted": "2026-11-30T09:14:02.118Z",
  "lastStarted": "2026-11-30T09:16:47.903Z",
  "spanMs": 165785,
  "hostCount": 12,
  "hosts": [{ "host": "play-fe.googleapis.com", "count": 141 }],
  "methods": { "GET": 290, "POST": 95 },
  "statusClasses": { "2xx": 371, "3xx": 6, "4xx": 8 },
  "bodyKinds": { "protobuf": 120, "json": 98, "image": 77, "empty": 60, "text": 30 }
}
```

```
> har_endpoints { "handle": "6f1c…", "host": "play-fe", "limit": 2 }
{
  "total": 23,
  "count": 2,
  "offset": 0,
  "endpoints": [
    { "method": "POST", "host": "play-fe.googleapis.com", "path": "/fdfe/ees/acquire",
      "count": 6, "statuses": { "200": 5, "429": 1 }, "firstId": 254 },
    { "method": "GET", "host": "play-fe.googleapis.com", "path": "/fdfe/details/{id}",
      "count": 41, "statuses": { "200": 41 }, "firstId": 12 }
  ]
}
```

## 3. Find entries

Lists return entry IDs and no bodies:

```
> har_filter { "handle": "6f1c…", "keyword": "acquire", "limit": 5 }
{
  "count": 5,
  "entries": [
    { "id": 254, "seq": 254, "method": "POST", "host": "play-fe.googleapis.com",
      "path": "/fdfe/ees/acquire?theme=2", "status": 200, "respSize": 14089,
      "respKind": "protobuf", "respMime": "application/x-protobuf" }
  ]
}
```

## 4. Read an entry

Look at the structure of a JSON body:

```
> har_body_shape { "handle": "6f1c…", "id": 31 }
{
  "id": 31,
  "target": "response",
  "sizeBytes": 2210,
  "shape": { "user": { "id": "number", "name": "string" }, "items": { "array": 12, "item": { "sku": "string" } } }
}
```

Decode a protobuf body without a `.proto` file:

```
> har_decode_body { "handle": "6f1c…", "id": 254, "target": "request" }
{
  "id": 254,
  "target": "request",
  "kind": "protobuf",
  "sizeBytes": 15234,
  "text": "1 {\n  1: \"subs:com.example.app:premium\"\n  2: 15\n}\n2 {\n  7 {\n    1: \"billingClientSessionId\"\n  }\n}"
}
```

To select a sub-field, add a dotted field-number path, for example `"path": "2.7"`.

## 5. Reproduce a request as cURL

Secret headers are masked by default:

```
> har_generate_curl { "handle": "6f1c…", "id": 254 }
{
  "id": 254,
  "curl": "curl -X POST 'https://play-fe.googleapis.com/fdfe/ees/acquire?theme=2' \\\n  -H 'authorization: Bearer… (812 chars)' \\\n  -H 'content-type: application/x-protobuf'",
  "note": "Secret header values are masked. Use reveal:true for a command that runs."
}
```

## 6. Close the file

```
> har_close { "handle": "6f1c…" }
{ "closed": "6f1c…", "freed": true }
```

## Notes

- Entry IDs start at 0 and follow the order of `startedDateTime`.
- A large body returns a preview. To get the full body, use `full: true` in `har_get`.
- If a tool reports an unknown handle, the server restarted. Call `har_open` again.
