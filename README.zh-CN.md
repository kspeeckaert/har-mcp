# har-mcp

[English](README.md) | 简体中文

面向**逆向工程与流量研究**的 MCP 服务器，专攻**大型 HAR 文件**分析与**无 schema 的 protobuf / gRPC 解码**。

它把巨大、不透明的 HAR 抓包（满是二进制 protobuf 体）变成定向的结构化查询——让你的 AI 助手不必再"掉到 Python 里"手动解码某个字段。

## 为什么做这个

抓包工具（Reqable、Charles、mitmproxy…）导出 HAR。对于走 protobuf/gRPC 的应用（Google Play、各类 gRPC 服务…），这些 HAR 又大、body 又是不透明二进制。现有方案要么截断大 body，要么逼你写一次性脚本。

`har-mcp` 的不同之处：

- **绝不静默截断**：body 全量存储。大 body 默认返回带大小的预览，需要时 `full:true` 取全量，或用结构化解码。
- **无 schema protobuf 解码**：不需要任何 `.proto` 即可解出字段号、wire 类型、嵌套消息、字符串、字节——直接看清混淆/私有协议。
- **任意路径、无锁定**：每个工具都接受任意 `.har` 路径（或已索引名），无需配置固定工作目录。
- **可扩展到 100MB+ HAR**：流式建索引 + SQLite 分表（瘦元数据表 vs 隔离的 body blob），列表/过滤秒回、内存恒定。
- **以 id 寻址、贴合 Reqable**：用 Reqable 自带的 `_id` / `_uid` 定位条目，对齐官方 Reqable MCP 的「filter → id → 按 id 操作」范式。

## 快速开始

### 1. 安装 Bun

har-mcp 运行在 [Bun](https://bun.sh) 上（使用内置 `bun:sqlite`，无需编译任何 native 依赖）。

```bash
# macOS / Linux
curl -fsSL https://bun.sh/install | bash
# Windows (PowerShell)
powershell -c "irm bun.sh/install.ps1 | iex"
```

用 `bun --version` 验证（需 ≥ 1.1）。

### 2. 获取 har-mcp

二选一：

- **从源码**（推荐）：

  ```bash
  git clone https://github.com/yynag/har-mcp.git
  cd har-mcp
  bun install
  ```

- **从 Releases 下载编译好的 JS**：在 [最新 release](https://github.com/yynag/har-mcp/releases) 下载 `index.js`——由 CI 构建、已打包全部依赖，只需 Bun 即可运行（`bun /path/to/index.js`）。

### 3. 配置你的 MCP 客户端

无需配置目录——你通过工具**按路径**指定 HAR 文件（见第 4 步）。

**opencode**（`opencode.jsonc`）：

```jsonc
"har": {
  "type": "local",
  "command": ["bun", "run", "/绝对路径/har-mcp/src/index.ts"],
  "enabled": true
}
```

用 release 的编译 JS（而非源码）：

```jsonc
"har": {
  "type": "local",
  "command": ["bun", "/绝对路径/index.js"],
  "enabled": true
}
```

**Claude Desktop / Cursor / 任意 stdio 客户端**（`claude_desktop_config.json` / `mcp.json`）：

```json
{
  "mcpServers": {
    "har": {
      "command": "bun",
      "args": ["run", "/绝对路径/har-mcp/src/index.ts"]
    }
  }
}
```

可选设置 `HAR_DB_PATH`（env）指定索引数据库位置。

### 4. 加载 HAR 并开始

加载单个文件或整个目录，然后按 ID 查询：

```
har_index { "target": "/path/to/captures" }     # 或单个 /path/to/file.har
har_filter { "keyword": "acquire" }              # -> 得到 ID
har_decode_body { "id": 254, "target": "request" }
```

多数工具的 `file` 参数也直接接受任意 `.har` 路径——会按需自动索引，所以你甚至可以跳过 `har_index`。

## 加载与清理

- **加载**：`har_index { target }`，`target` 可以是单个 `.har` 文件或一个目录（索引其中所有 `*.har`）。`har_files { dir }` 可选地扫描目录登记文件，并始终列出当前注册表。
- **索引即派生缓存**：HAR 文件是 source of truth。SQLite 索引随时可删除重建；清理绝不触碰你的 HAR 文件。
- **自动清理**：`har_files` / `har_index` 会自动删除磁盘上已不存在的文件索引，随后 `VACUUM` 回收空间。
- **手动删除**：`har_forget { file }` 按路径或名字删除某文件的索引并回收空间。

## 配置项

| 变量 / 参数 | 说明 | 默认 |
|---|---|---|
| `HAR_DB_PATH` / `--db` | 索引数据库路径 | `<tmpdir>/har-mcp/index.db` |
| `HAR_PREVIEW_BYTES` | body 预览阈值 | `8192` |
| `HAR_DECODE_MAX_DEPTH` | protobuf 递归深度 | `12` |
| `HAR_FILTER_LIMIT` | 默认返回条数 | `100` |

## 工具

| 工具 | 说明 |
|---|---|
| `har_files` | 列出已索引文件（注册表）；可选先扫描某目录。自动清理已删除文件。 |
| `har_index` | 建/重建索引。`target` = 单个 `.har`、一个目录，或省略以复检所有已登记文件。 |
| `har_forget` | 按路径或名字删除某文件索引并回收空间。 |
| `har_filter` | 过滤条目 → 返回带 ID 的紧凑行（无 body）；`file` 接受任意路径，大文件也秒回。 |
| `har_get_by_id` | 按 Reqable ID 取完整条目（headers + body）；二进制转 base64；默认预览，`full:true` 取全量。 |
| `har_generate_curl` | 按 ID 生成 cURL 命令。 |
| `har_decode_body` | 无 schema 解 protobuf（自动 base64/gzip/gRPC）；可用 `path` 聚焦子字段（如 `1.11`）。 |
| `har_diff` | 两个解码后 body 的字段级 diff（适合"成功请求 vs 我的请求"对比）。 |
| `har_search` | 关键词检索 url/host/headers（FTS），可选 text body。 |

### 典型流程

1. `har_index { target: "/path/to/captures" }` → 加载。
2. `har_filter { keyword: "acquire" }` → 拿到关心的 ID。
3. `har_decode_body { id: 254, target: "request" }` → 看 protobuf。
4. `har_diff { idA: 3, idB: 947, target: "request" }` → 精确看哪些字段不同。
5. `har_generate_curl { id: 3 }` → 复现请求。

## 工作原理

**存储**：每个 HAR 在首次被引用时用 `stream-json` 流式索引进 SQLite：

- `files`——已索引 HAR 的注册表（路径/名字/大小/状态），以绝对路径为键。
- `entries`——瘦元数据表（method/host/path/status/kind/size），建索引；过滤只扫这张表。
- `bodies`——headers + 全量 body BLOB，仅按 ID 取，列表时永不扫描。
- `entries_fts`——对 url/host/path/headers 建 FTS5 供 `har_search`（不可用时降级 LIKE）。

**body 分类**：`content.encoding == "base64"` 标记二进制体。由于 `mimeType` 常缺失或错误，按魔数二次判定：gzip（`1f 8b`）、gRPC 帧（`00`+匹配的 BE 长度）、protobuf（低 tag 字节）、image、text、binary。

**protobuf 解码**：无 schema 线格式解码器遍历 varint / fixed32 / fixed64 / length-delimited。length-delimited 值若是**无硬控制字符的合法 UTF-8** 则渲染为**字符串**；否则严格"整块可解析"试探为**嵌套消息**；最后回退为 **hex 字节**。以此在无 schema 下干净区分文本与子消息。gRPC 剥 5 字节帧头（支持多帧）；gzip 防御性解压。深度/字段数/字符串长度限制保证输出可控。

**ID**：`id` 是 Reqable 的 `_id`（人类友好）；`uid` 是 `_uid`（全局唯一）。若某 `id` 出现在多个文件（如同一抓包导出两次），用 `file`（路径或名字）消歧；结果会带 `_note`。

## 开发

```bash
bun install
bun run typecheck          # tsc --noEmit
bun run test:ci            # 合成夹具测试：按路径索引、prune、forget、解码（CI 安全）
bun run smoke              # store + 解码器冒烟测试（HAR_DIR 指向真实 HAR）
bun run smoke:mcp          # MCP 协议端到端测试
bun run build:js           # 打包到 dist/index.js
bun run build              # 单文件二进制
```

CI（`.github/workflows/build.yml`）执行 typecheck + `test:ci`，打包 `dist/index.js` 作为 artifact 上传，并在 `v*` tag 时附带到 release。

## 许可

MIT，见 [LICENSE](LICENSE)。
