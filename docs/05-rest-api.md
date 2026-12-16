# 05 REST API 契约

> 状态：**契约草案，待 Codex 确认与实现**。服务器、路径、数据库尚未配置；本节地址为计划值，上线前以 Codex 部署结果为准。不得向航运项目 `/shipping/api` 写入任何备货数据。

## 1. 基础

| 项 | 值 |
|---|---|
| 写入/交付 API | `https://198.84.104.201/restock/api/v1` |
| 页面只读 | `https://198.84.104.201/restock/api/state` |
| 页面静态资源 | `https://198.84.104.201/restock/` |
| 内容类型 | 截面 `application/json; charset=utf-8`；附件 `multipart/form-data` |
| 大小上限 | 单个截面正文 50 MiB；单附件 50 MiB |

## 2. 鉴权（`/restock/api/v1/*`，`openapi.json` 除外）

WorkBuddy 用本机 Ed25519 私钥签发 120 秒 JWT：

```
header  {"alg":"EdDSA","typ":"JWT"}
claims  {"iss":"workbuddy","aud":"pangu-restock:snapshots","iat":<unix秒>,"exp":<unix秒>,"jti":"<可选随机>"}
请求头   Authorization: Bearer <JWT>
```

- 服务端持有已登记公钥（环境变量，不入库、不入仓库）；校验 `aud`、时间窗（`exp − iat ≤ 120`，`iat ≤ now + 15`）。
- 失败返回 `401 {"status":401,"error":"..."}`，`WWW-Authenticate: Bearer realm="restock-snapshots"`。
- 客户端代码从环境变量或系统钥匙串读取私钥路径，不打印令牌；本机默认 `~/.ssh/pangu-purchase-deploy`，可用 `RESTOCK_KEY` 覆盖（以最终配置为准）。

## 3. 接口清单

| 方法 | 路径 | 鉴权 | 用途 |
|---|---|---|---|
| POST | `/api/v1/snapshots/validate` | JWT | 校验完整截面，不写入 |
| PUT | `/api/v1/snapshots/{date}` | JWT | 提交指定日期完整截面（新建/修订） |
| GET | `/api/v1/snapshots/current` | JWT | 查询当前生效截面摘要 |
| GET | `/api/v1/snapshots/{date}` | JWT | 查询指定日期最新摘要 + ETag |
| GET | `/api/v1/snapshots?limit=30` | JWT | 历史截面摘要列表（按日期倒序，可选） |
| POST | `/api/v1/files` | JWT | 上传单个附件（multipart） |
| GET | `/api/v1/files/{id}` | JWT | 附件元数据 |
| GET | `/api/v1/files?refType=&refId=` | JWT | 按业务对象列出附件（可选） |
| GET | `/api/v1/openapi.json` | 无 | 接口定义 |
| GET | `/api/state` | 无（同源页面） | 页面只读数据：`{version, id, date, sha256, dataset}` |
| GET | `/api/health` | 无 | 存活检查 `{status:"ok"}` |

## 4. 摘要对象（Summary）

```json
{
  "id": 5,
  "version": 3,
  "status": "imported",
  "date": "2026-12-16",
  "skuCount": 54,
  "stockRows": 183,
  "inboundOrders": 79,
  "inboundPending": 23,
  "outboundDailyRows": 1200,
  "vessels": 36,
  "purchases": 163,
  "boxSpecs": 20,
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "importedAt": "2026-12-16T17:30:00+08:00"
}
```

- `id`：截面行 ID；`version`：同日修订版本（首次提交为 1，同日每次内容变更 +1）。
- `status`：`validated`（仅校验回执）、`imported`（已写入）、`unchanged`（内容与当前一致）、`empty`（空库 current）。
- `empty` 返回：`{"id":0,"version":0,"status":"empty","date":null,"sha256":null}`。

## 5. 端点与示例

### 5.1 `POST /api/v1/snapshots/validate`

请求体：完整截面 JSON（`Content-Type: application/json`）。
成功 `200`：

```json
{
  "status": "validated",
  "id": 5,
  "date": "2026-12-16",
  "skuCount": 54,
  "stockRows": 183,
  "inboundOrders": 79,
  "inboundPending": 23,
  "outboundDailyRows": 1200,
  "vessels": 36,
  "purchases": 163,
  "boxSpecs": 20,
  "sha256": "9c1f...",
  "currentId": 5
}
```

说明：`id` 为当前生效截面 ID（空库为 0），只表示校验时状态，不等同于写入回执。校验失败返回 `422`（见第 6 节）。

### 5.2 `PUT /api/v1/snapshots/{date}`

- 路径 `date` 必须等于 body `date`，否则 `422`。
- 首次提交新日期：无 `If-Match`，返回 `201`，`id` 为新截面 ID，`version=1`。
- 同日修订：必须带 `If-Match: "<当前该日 id>"`（ETag 为带双引号的十进制 ID）。
  - 缺失 `If-Match`：`428`。
  - `If-Match` 不是该日期当前 ID：`412`（版本冲突，不写入）。
  - 内容（规范化 JSON 的 sha256）与该日期当前一致：`200 {"status":"unchanged", ...}`，不产生新版本。
  - 内容不同：`200 {"status":"imported","id":7,"version":2,...}`，同一日期行替换，`version` 递增。
- 日期早于当前生效截面日期：`409`（早于当前业务日期，不写入）。
- 超过 50 MiB：`413`；非 JSON：`415`。

成功响应（201 或 200）：

```json
{
  "status": "imported",
  "id": 7,
  "version": 2,
  "date": "2026-12-16",
  "skuCount": 54,
  "stockRows": 183,
  "inboundOrders": 79,
  "inboundPending": 23,
  "outboundDailyRows": 1200,
  "vessels": 36,
  "purchases": 163,
  "boxSpecs": 20,
  "sha256": "5d41402abc4b2a76b9719d911017c5920f8a1b0c9c3f4d2e1a6b7c8d9e0f1a2b",
  "importedAt": "2026-12-16T17:40:00+08:00"
}
```

提交成功后客户端必须核对 `date` 与各计数是否与本地一致。写入原子化：校验/写入失败不改变当前截面。

### 5.3 `GET /api/v1/snapshots/current`

`200` 返回当前截面 Summary（见第 4 节）；空库返回 `status: "empty"`。响应头 `ETag: "5"`。

### 5.4 `GET /api/v1/snapshots/{date}`

`200` 返回该日期最新 Summary，响应头 `ETag: "7"`；不存在 `404`。用于同日修订前取得 `If-Match`。

### 5.5 `GET /api/v1/snapshots?limit=30`

`200`：

```json
{ "items": [ { "id": 7, "version": 2, "date": "2026-12-16", "sha256": "...", "importedAt": "..." } ], "limit": 30 }
```

### 5.6 `POST /api/v1/files`（multipart/form-data）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `snapshotId` | integer | 是 | PUT 回执 `id`；必须为已存在截面 ID |
| `refType` | enum | 是 | `snapshot` / `sku` / `inbound` / `container` |
| `refId` | string | 是 | 对应对象键：`date` / `sku` / `inboundNo` / `containerNo` |
| `label` | string | 否 | 类型标签（≤96 UTF-8 字节），如「出库明细导出」「箱规表」 |
| `file` | binary | 是 | 单个文件，≤50 MiB；文件名 ≤255 字节，且须包含 refId |

允许扩展名：`csv`、`xlsx`、`xls`、`pdf`、`png`、`jpg`、`jpeg`。

首次保存 `201`、同内容重试 `200`、同 ref 同名但内容/标签不同 `409`：

```json
{
  "id": 12,
  "snapshotId": 7,
  "refType": "snapshot",
  "refId": "2026-12-16",
  "name": "outbound_20261216.csv",
  "label": "出库明细导出",
  "size": 20480,
  "sha256": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
  "status": "uploaded",
  "createdAt": "2026-12-16T17:45:00+08:00"
}
```

`status`：`uploaded`（首次）/ `unchanged`（重试命中）。`404`：snapshotId 或 refId 不存在。`422`：字段缺失/扩展名不允许/文件名不含 refId。

### 5.7 `GET /api/v1/files/{id}`

返回上节附件元数据（不含二进制）。`404` 不存在。

### 5.8 `GET /api/v1/files?refType=sku&refId=DEMO-001`

返回 `{"items":[...]}`；参数缺失时 `422`。

### 5.9 `GET /api/state`（页面只读）

无需 JWT，同源访问；返回当前生效截面：

```json
{
  "version": 2,
  "id": 7,
  "date": "2026-12-16",
  "sha256": "5d4140...",
  "dataset": { "date": "2026-12-16", "meta": {}, "config": {}, "skus": [], "...": "与提交截面一致" }
}
```

空库返回 `{"version":0,"id":0,"date":null,"sha256":null,"dataset":null}`。响应头 `Cache-Control: no-store`。

## 6. 错误与状态码

错误体统一：

```json
{ "status": 422, "error": "校验失败", "fields": [ { "path": "skus[3].pack", "message": "must be >= 1" } ] }
```

`fields` 仅 `422` 时给出（可截断为前 50 条）。

| 状态码 | 含义 |
|---|---|
| 200 | 成功（校验、查询、修订、幂等未变更） |
| 201 | 新建截面或首次上传附件成功 |
| 400 | 请求体不是合法 JSON |
| 401 | 未授权 / JWT 无效或过期 |
| 404 | 资源不存在（snapshot 日期、file id、refId） |
| 409 | 日期早于当前生效截面；附件同 ref 同名冲突 |
| 412 | `If-Match` 版本冲突 |
| 413 | 正文/附件超过 50 MiB |
| 415 | Content-Type 不支持 |
| 422 | 业务校验失败（字段列表） |
| 428 | 修订已有日期缺少 `If-Match` |
| 500/503 | 服务端异常/维护 |

## 7. 幂等与并发

- 截面：同日期同内容（规范化 JSON 的 sha256 一致）重复 PUT 返回 `unchanged`，不产生新版本。
- 同日修订用 `If-Match` 乐观锁；两个客户端并发修订时后到者得 `412`，需重新 GET 后再提交。
- 附件：`(refType, refId, name)` 相同且内容 sha256、label 相同 → 返回首次附件记录；内容不同 → `409`，保留原件，由人工确认。
- 服务端写入使用单事务：`INSERT/UPDATE` 截面 + 更新当前指针 + 记录审计；失败全部回滚。

## 8. 客户端提交顺序（WorkBuddy 取数程序）

```
1. GET  /snapshots/current               → currentId/date
2. POST /snapshots/validate  <snapshot>  → 核对 counts 与 sha256
3. PUT  /snapshots/{date}    <snapshot>  → 新日期无需 If-Match；同日修订 GET /snapshots/{date} 取 ETag 后带 If-Match
4. 核对回执 date/version/skuCount/outboundDailyRows
5. POST /files（逐个）           → 核对 size、sha256
6. GET  /snapshots/current                → 确认当前 id/version
```

## 9. OpenAPI

机器可读定义：[openapi.json](../openapi.json)（OpenAPI 3.1；`servers` 为 `https://198.84.104.201/restock`，路径带 `/api/v1/...` 前缀，页面只读接口为 `/api/state`、`/api/health`）。
