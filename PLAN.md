# har-mcp 实施计划

一个面向逆向/抓包研究的 HAR 分析 MCP 服务器。把巨大、不透明的 HAR（含 protobuf/gRPC 二进制体）变成定向的结构化查询，让 AI 客户端无需再"掉到 Python 里手动解码"。

- 运行时：**Bun**（`bun:sqlite` 内置稳定 + 直跑 TS 免构建）
- 传输：stdio（`@modelcontextprotocol/sdk@1.30.0`）
- 索引：SQLite 分层（元数据瘦表 + body 大字段隔离 + FTS5），流式建索引，支持 100MB+ HAR
- 许可：MIT，目标开源

---

## 1. 设计原则

1. **HAR 文件是 source of truth**：SQLite 仅是派生索引，可随时删除重建。
2. **绝不静默截断 body**：始终返回真实大小；默认给预览，`full:true` 或 `decode_body`（结构化）取全量。
3. **透明**：工具暴露结构化查询，不暴露不透明 blob。
4. **通用可扩展**：流式解析 + 元数据/body 分表，列表/过滤永不触碰大 body，内存恒定。
5. **id 寻址对齐官方**：复用 Reqable HAR 中的 `_id`（人类友好）+ `_uid`（UUID 全局唯一），对齐官方 `capture_live_*` 的「filter→id→按 id 操作」范式。

## 2. 存储架构（关键扩容设计）

**元数据与 body 分表**是 100MB+ 的核心：`har_filter`/列表只扫瘦 `entries` 表（秒回），body 仅在 `get_by_id`/`decode_body` 时按 id 单取。

```sql
CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  size INTEGER, mtime INTEGER,
  entry_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',   -- pending|indexing|ready|error
  indexed_at INTEGER
);

CREATE TABLE entries (             -- 瘦表，建 host/method/status/rid 索引
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  rid INTEGER,                     -- Reqable _id
  uid TEXT,                        -- Reqable _uid
  seq INTEGER,                     -- 文件内 0-based 序号
  method TEXT, scheme TEXT, host TEXT, path TEXT, url TEXT,
  status INTEGER, status_text TEXT, started TEXT, app TEXT,
  req_mime TEXT, resp_mime TEXT,
  req_size INTEGER, resp_size INTEGER,
  resp_kind TEXT,                  -- empty|text|json|protobuf|grpc|gzip|image|binary
  UNIQUE(file_id, rid)
);

CREATE TABLE bodies (              -- 大字段隔离，仅按 id 取
  entry_rowid INTEGER PRIMARY KEY REFERENCES entries(rowid) ON DELETE CASCADE,
  req_headers TEXT, resp_headers TEXT,     -- JSON
  req_body BLOB, resp_body BLOB,
  req_body_enc TEXT, resp_body_enc TEXT    -- text|binary
);

CREATE VIRTUAL TABLE entries_fts USING fts5(url, host, path, headers);  -- 全文检索，失败则降级 LIKE
```

- **建索引**：`stream-json` 流式取 `log.entries.item`，逐条 insert（单条峰值内存 ≈ 最大单 entry），整文件包一个事务。按 `mtime/size` 失效重建。
- **DB 位置**：默认 `os.tmpdir()/har-mcp-<sha1(HAR_DIR)[:8]>.db`，可用 `HAR_DB_PATH` 覆盖（不污染用户数据目录）。

## 3. body 解码与分类（依据真实 HAR 探测）

- body 在 `response.content.text`，`encoding:"base64"` 表示二进制；`size`=解码后长度。请求体在 `request.postData`。
- Reqable 已解压传输层 gzip（实测 0 个 gzip），仍保留 gzip 兜底。
- 分类 `classifyKind(mime, buf)`（mime 不可靠，以魔数为主）：
  - `1f 8b` → gzip
  - `00` + 4 字节 BE 长度 == 剩余长度 → grpc（剥 5 字节帧头后是 protobuf）
  - 首字节为低 protobuf tag → protobuf
  - mime text/json 或可读 UTF-8 → text/json
  - mime image/* → image；其余 → binary
- 忽略未知 `_` 前缀键，仅保留 `_id/_uid/_app`。

## 4. 工具集（id/uid 寻址，对齐官方）

| 工具 | 对标 | 入参 | 出参 |
|---|---|---|---|
| `har_files` | — | `{refresh?}` | 文件列表：name/path/size/entryCount/status |
| `har_index` | — | `{file?, force?}` | 建/重建索引结果（条数、耗时） |
| `har_filter` | `capture_live_filter` | `{file?,host?,method?,mime?,status?,kind?,keyword?,limit?,offset?}` | 紧凑行 `{id,uid,file,seq,method,host,path,status,respSize,respKind}` |
| `har_get_by_id` | `capture_live_get_by_id` | `{id, file?, part?, full?}` | 单条 headers/body；二进制自动 base64；预览+`full` 防误炸 |
| `har_generate_curl` | `capture_live_generate_curl` | `{id, file?}` | cURL 文本 |
| `har_decode_body` | （增值） | `{id, file?, target?, path?, maxDepth?, full?}` | 无 schema protobuf 字段树（结构化+缩进文本） |
| `har_diff` | （增值） | `{idA, idB, file?, target?}` | 字段级 diff（+/-/~ 行） |
| `har_search` | （增值） | `{query, scope?, file?, limit?}` | 命中 id + 片段 |

- id 跨文件不唯一（仅 `Play购买.har` 与 `Play购买_fmt.har` 这对同源导出冲突）：`get_by_id` 命中多条时返回首条并附 `_note` 列出来源，或用 `file` 消歧。

## 5. protobuf 无 schema 解码器

- wire format：varint / fixed64 / length-delimited / fixed32。
- length-delimited 递归试探：能完整解析且字段号合理 → 视为嵌套 message；否则 → 可打印 UTF-8 当 string，再否则 hex/bytes。
- 限制：`maxDepth`（默认 12）、单值字符串渲染上限、字段数上限，防上下文爆炸。
- gRPC：剥 5 字节帧头（支持多帧）；gzip：先 gunzip。
- 输出：结构化树 + 缩进文本；`diff` 将树展平为 `path→scalar` 映射后做集合 diff。

## 6. 目录结构与文件职责

```
har-mcp/
  PLAN.md / README.md / README.zh-CN.md / LICENSE(MIT) / .gitignore
  package.json        # bun scripts; deps: @modelcontextprotocol/sdk, zod, stream-json; dev: @types/bun, typescript
  tsconfig.json       # ES2022, NodeNext/Bundler, strict, types:["bun"]（仅编辑器/类型检查）
  src/
    types.ts          # HarEntry/HarFile/EntryRow/DecodedField 等类型
    config.ts         # env/arg 解析：HAR_DIR/--dir、HAR_DB_PATH、阈值；零硬编码
    har.ts            # body 解码(base64/text)、classifyKind、toCurl、归一化
    protobuf.ts       # 无 schema 线格式解码器 + gzip/grpc 处理 + 渲染
    diff.ts           # 字段级 diff（树展平→映射→集合差）
    store.ts          # bun:sqlite schema/索引(stream-json)/查询/FTS/消歧
    index.ts          # MCP server bootstrap + 8 工具注册(zod schema)
  scripts/smoke.ts    # 直连 store/decoder 的端到端冒烟测试
  examples/           # 示例 HAR 与调用样例
```

## 7. 依赖与配置

- 运行依赖：`@modelcontextprotocol/sdk@^1.30.0`、`zod@^3.25`（SDK 必需 peer）、`stream-json@^3.5.0`（内置 Bun 支持）。
- 开发依赖：`typescript`、`@types/bun`。
- SQLite：`bun:sqlite`（内置，零安装）。
- 配置（env/arg，零硬编码）：

| 变量 | 说明 | 默认 |
|---|---|---|
| `HAR_DIR` / `--dir` | HAR 所在目录 | 当前工作目录 |
| `HAR_DB_PATH` | 索引 DB 路径 | `tmpdir/har-mcp-<hash>.db` |
| `HAR_PREVIEW_BYTES` | body 预览阈值 | 8192 |
| `HAR_DECODE_MAX_DEPTH` | protobuf 递归深度 | 12 |
| `HAR_FILTER_LIMIT` | filter 默认条数 | 100 |

## 8. 构建 / 运行 / 接入

```bash
cd /Users/yangyang/Workspace/har-mcp
bun install
bun run scripts/smoke.ts        # 冒烟测试（直连逻辑层）
bun run src/index.ts            # 启动 MCP server（stdio）
# 可选单文件分发：
bun build src/index.ts --compile --outfile har-mcp
```

opencode.jsonc 注册（不擅自改现有配置，按需添加）：
```jsonc
"har": {
  "type": "local",
  "command": ["bun", "run", "/Users/yangyang/Workspace/har-mcp/src/index.ts"],
  "environment": { "HAR_DIR": "/Users/yangyang/Workspace/receipt-android/devdata/har" },
  "enabled": true
}
```

## 9. 实施阶段（可勾选）

- [x] 环境检查 + 依赖 pin
- [x] 创建目录 + 本 PLAN.md
- [ ] 脚手架（package.json/tsconfig/.gitignore/LICENSE）
- [ ] 存储层（config/types/store + 流式索引）
- [ ] har.ts（解码/魔数/curl/归一化）
- [ ] protobuf.ts（线格式解码器）
- [ ] diff.ts
- [ ] index.ts（MCP server + 8 工具）
- [ ] bun install + 冒烟测试
- [ ] 开源打磨（README 双语/examples/git init）

## 10. 验收标准

1. 7 个 HAR 全部索引成功，条数匹配（big=385；总 415）。
2. `har_filter` 按 host/keyword("acquire") 命中且秒回（仅扫瘦表）。
3. `har_get_by_id` 取 acquire 条目，body 完整（给出真实大小，无静默截断）。
4. `har_decode_body` 对 protobuf/gRPC 条目产出非空字段树。
5. `har_diff` 对两条同类条目产出 +/-/~ 差异。
6. `har_search("acquire")` 命中。
7. **协议校验**：解码某携带 device_context 的请求体，能在 `f1→f11` 定位到 Gaia ID（64 位整数字符串），验证解码正确性（依据 receipt-android MEMORY.md）。
8. **扩容验证**：对大文件索引内存恒定（流式），列表不触碰 body。

## 11. 风险与对策

| 风险 | 对策 |
|---|---|
| protobuf 启发式误解 | 限深+字段号校验+hex 兜底+子路径定位 |
| 超大文本 body（如 3.8MB HTML）误炸上下文 | 默认预览+显式大小+`full` 开关，绝不静默截断 |
| id 跨文件冲突（同源导出对） | `_uid`/`file` 消歧，结果附 `_note` 透明提示 |
| FTS5 不可用 | try/catch 降级为 LIKE 扫描 |
| MCP SDK 在 Bun 上的兼容性 | 冒烟测试 + 真实 MCP 握手验证 |

## 12. 开源清单

- README.md（英）+ README.zh-CN.md（中）：动机/安装/配置/工具表/示例/设计要点
- LICENSE（MIT）、.gitignore（node_modules/dist/*.db）
- examples/：示例与调用样例
- package.json `bin` 以便日后 `bunx`/npm 发布
- `git init` 本地初始化（**不 push**，远程仓库由用户决定）
