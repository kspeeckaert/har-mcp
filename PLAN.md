# har-mcp 实施计划（v0.2 定稿）

一个面向逆向/抓包研究的 HAR 分析 MCP 服务器。把巨大、不透明的 HAR（含 protobuf/gRPC 二进制体）变成定向的结构化查询，让 AI 客户端无需再"掉到 Python 里手动解码"。

- 运行时：**Bun**（`bun:sqlite` 内置稳定 + 直跑 TS 免构建）
- 传输：stdio（`@modelcontextprotocol/sdk@1.30.0`）
- 索引：SQLite 分层（元数据瘦表 + body 大字段隔离 + FTS5），流式建索引，支持 100MB+ HAR
- 寻址：**任意 `.har` 路径**或已索引名，无固定目录锁定
- 许可：MIT，已开源（github.com/yynag/har-mcp）

---

## 1. 设计原则

1. **HAR 文件是 source of truth**：SQLite 仅是派生索引，可随时删除重建；清理绝不触碰 HAR。
2. **绝不静默截断 body**：始终返回真实大小；默认预览，`full:true` 或 `decode_body`（结构化）取全量。
3. **任意路径无锁定**：每个工具接受任意 `.har` 路径（或已索引名）；无 HAR_DIR 之类固定目录配置。
4. **通用可扩展**：流式解析 + 元数据/body 分表，列表/过滤永不触碰大 body，内存恒定。
5. **id 寻址对齐官方**：复用 Reqable `_id`（人类友好）+ `_uid`（全局唯一），对齐官方 `capture_live_*` 的「filter→id→按 id 操作」范式。

## 2. 存储架构（关键扩容设计）

**元数据与 body 分表**是 100MB+ 的核心：`har_filter`/列表只扫瘦 `entries` 表（秒回），body 仅在 `get_by_id`/`decode_body` 时按 id 单取。

```sql
CREATE TABLE files (           -- 注册表，以绝对路径为键
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT UNIQUE NOT NULL, name TEXT, size INTEGER, mtime INTEGER,
  entry_count INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', indexed_at INTEGER
);
CREATE TABLE entries (         -- 瘦表，建 host/method/status/rid/kind 索引
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  rid INTEGER, uid TEXT, seq INTEGER,
  method TEXT, scheme TEXT, host TEXT, path TEXT, url TEXT,
  status INTEGER, status_text TEXT, started TEXT, app TEXT,
  req_mime TEXT, resp_mime TEXT, req_size INTEGER, resp_size INTEGER, resp_kind TEXT,
  UNIQUE(file_id, rid)
);
CREATE TABLE bodies (          -- 大字段隔离，仅按 id 取
  entry_rowid INTEGER PRIMARY KEY REFERENCES entries(rowid) ON DELETE CASCADE,
  req_headers TEXT, resp_headers TEXT, req_body BLOB, resp_body BLOB,
  req_body_enc TEXT, resp_body_enc TEXT
);
CREATE VIRTUAL TABLE entries_fts USING fts5(url, host, path, headers);  -- 失败则降级 LIKE
```

- **建索引**：`stream-json` 流式取 `log.entries.<n>`（v3.5.0 用正则 `/^log\.entries\.\d+/`，旧版 `.item` 通配已失效），逐条 insert（单条峰值内存 ≈ 最大单 entry），整文件一个事务。按 `mtime/size` 失效重建。
- **DB 位置**：默认 `os.tmpdir()/har-mcp/index.db`（单一共享，文件来自任意位置故不再按目录分库），可用 `HAR_DB_PATH` 覆盖。

## 3. 加载与清理（生命周期）

- **加载**：`har_index { target }`（target = 单文件或目录）；工具的 `file` 参数传路径会按需自动索引。`har_files { dir? }` 可扫描登记并始终列出注册表。
- **自动清理**：`har_files`/`har_index` 调用 `pruneMissing()`——删除磁盘已不存在的文件索引（CASCADE entries/bodies + fts），有删除即 `VACUUM`。
- **手动删除**：`har_forget { file }` 按路径/名字删某文件索引 + `VACUUM`。
- **安全性**：清理只删派生索引，HAR 文件本身绝不动。

## 4. body 解码与分类

- body 在 `response.content.text`，`encoding:"base64"` 表示二进制；请求体在 `request.postData`。
- 分类 `classifyKind(mime, buf)`（mime 不可靠，以魔数为主）：`1f 8b`→gzip；`00`+匹配 BE 长度→grpc；低 tag→protobuf；mime image→image；可读→text/json；其余 binary。
- 忽略未知 `_` 前缀键，仅保留 `_id/_uid/_app`。

## 5. 工具集（9 个，id/uid 寻址）

| 工具 | 入参 | 说明 |
|---|---|---|
| `har_files` | `{dir?}` | 列注册表；可选先扫描目录；自动 prune |
| `har_index` | `{target?, force?}` | target=文件/目录；省略复检全部 |
| `har_forget` | `{file}` | 删某文件索引并回收空间 |
| `har_filter` | `{file?,host?,method?,mime?,status?,kind?,keyword?,limit?,offset?}` | 返回紧凑行（无 body）；file 接受任意路径 |
| `har_get_by_id` | `{id, file?, part?, full?}` | 单条 headers/body；二进制 base64；预览+`full` |
| `har_generate_curl` | `{id, file?}` | cURL 文本 |
| `har_decode_body` | `{id, file?, target?, path?, maxDepth?, full?}` | 无 schema protobuf 字段树；`path` 聚焦子字段 |
| `har_diff` | `{idA, idB, file?, target?}` | 字段级 diff（+/-/~） |
| `har_search` | `{query, scope?, file?, limit?}` | FTS（meta）+ 可选 body |

id 跨文件冲突（同源导出对）时用 `file`（路径/名）消歧，结果附 `_note`。

## 6. protobuf 无 schema 解码器

- wire format：varint / fixed64 / length-delimited / fixed32。
- length-delimited 判定顺序：**无硬控制字符的合法 UTF-8 → 字符串**（避免把 `"hi"` 误解为 `{13:105}`，并能解 CJK）；否则严格"整块可解析"→ 嵌套 message；否则 hex 字节。
- gRPC 剥 5 字节帧头（多帧）；gzip 先 gunzip。限深（默认 12）/限字段数/限字符串长度。
- `diff` 将树展平为 `path→scalar` 映射后做集合差。

## 7. 目录结构

```
har-mcp/
  PLAN.md / README.md / README.zh-CN.md / LICENSE(MIT) / .gitignore
  package.json        # bun scripts; deps: @modelcontextprotocol/sdk, zod, stream-json; dev: @types/bun, typescript
  tsconfig.json       # ES2022, Bundler, strict, types:["bun"], noEmit
  src/
    types.ts / config.ts / har.ts / protobuf.ts / diff.ts / store.ts / index.ts
  scripts/
    smoke.ts          # 真实 HAR 冒烟（store+decoder）
    mcp-smoke.ts      # MCP 协议端到端
    ci-test.ts        # 合成夹具：按路径索引 + prune + forget + 解码（CI 安全）
  tests/fixtures/tiny.har   # 合成夹具（无敏感数据）
  .github/workflows/build.yml
```

## 8. 配置（零固定目录）

| 变量 | 说明 | 默认 |
|---|---|---|
| `HAR_DB_PATH` / `--db` | 索引 DB 路径 | `tmpdir/har-mcp/index.db` |
| `HAR_PREVIEW_BYTES` | body 预览阈值 | 8192 |
| `HAR_DECODE_MAX_DEPTH` | protobuf 递归深度 | 12 |
| `HAR_FILTER_LIMIT` | filter 默认条数 | 100 |

## 9. 构建 / 运行 / 接入

```bash
bun install
bun run typecheck && bun run test:ci && bun run smoke && bun run smoke:mcp
bun run build:js      # dist/index.js（打包全部依赖）
bun run build         # 单文件二进制
```

opencode 接入（无需配目录，加载时用 `har_index { target }` 指路径）：
```jsonc
"har": { "type": "local", "command": ["bun", "run", "/path/har-mcp/src/index.ts"], "enabled": true }
```

## 10. 验收（已通过）

- typecheck 0 错；ci-test 11/11；smoke（真实 HAR）9/9；mcp-smoke（协议）9/9；`dist/index.js` 可独立启动。
- 真实 Play acquire 请求/响应正确解码（`com.openai.chatgpt`、`skuDetailsTokens`、`billingClientSessionId`、`付款成功` 等）。
- 按路径索引、pruneMissing、forgetFile 均验证通过。

## 11. 风险与对策

| 风险 | 对策 |
|---|---|
| protobuf 启发式误解 | 字符串优先（UTF-8 无控制字符）+ 严格整块解析 + hex 兜底 + 子路径定位 |
| 超大 body 误炸上下文 | 默认预览 + 显式大小 + `full`/decode 取全量，绝不静默截断 |
| id 跨文件冲突 | `file`（路径/名）消歧 + `_note` 透明提示 |
| FTS5 不可用 | try/catch 降级 LIKE |
| 索引只进不出 | pruneMissing 自动清理 + har_forget + VACUUM |

## 12. 演进记录

- v0.1：HAR_DIR 固定目录 + 基础 8 工具。
- v0.2：**移除 HAR_DIR**，全工具任意路径；新增 `har_forget` + 自动 pruneMissing/VACUUM 清理；修复短字符串误判为消息的解码缺陷；DB 改单一共享。
