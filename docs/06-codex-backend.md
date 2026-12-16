# 06 需要 Codex 完成的后端与部署事项

> 当前仓库为空、服务器未配置。以下为需要 Codex 实现/确认的清单，接口语义见 [05-rest-api.md](05-rest-api.md)，数据校验见 [04-snapshot-json.md](04-snapshot-json.md)。

## 1. 职责边界

| WorkBuddy | Codex |
|---|---|
| 备货业务口径、数据提取/清洗/生成完整截面、前端页面与图表、提交脚本、按回执核对 | 服务器与数据库、Go 服务、REST API 与鉴权、持久化、附件存储、自动部署、备份与监控、Nginx/TLS |

## 2. 服务器与基础设施

1. 仓库：`https://github.com/fangwater/pangu-restock`（公开），主分支 `main`；部署目标 `us_dev`，计划地址 `https://198.84.104.201/restock/`。
2. PostgreSQL：独立数据库 `pangu_restock`，独立账号（仅本库权限），不与 `pangu_shipping` 共用库或表。
3. Go 服务：默认监听 `127.0.0.1:18132`（待确认可用端口）；Nginx 反代 `/restock/api/`，静态 `/restock/`。
4. systemd 服务（如 `pangu-restock.service`）与发布脚本放 `ops/`；push `main` 自动同步构建，健康检查失败回滚上一二进制；Nginx/证书由管理员安装。
5. 备份：定时 `pg_dump` 与附件目录同步（保留策略由 Codex 定）；配置和密钥只存在服务器，不进仓库。
6. 环境变量（示例）：`DATABASE_URL`、`RESTOCK_WORKBUDDY_PUBLIC_KEY`（Ed25519 32 字节原始公钥的标准 Base64）、`RESTOCK_UPLOADS`（附件目录，默认 `/var/lib/pangu-restock/uploads`）、`RESTOCK_ADDR`。

## 3. 数据模型建议（PostgreSQL）

```sql
CREATE TABLE restock_snapshots (
  id          BIGSERIAL PRIMARY KEY,
  date        DATE NOT NULL,
  version     INTEGER NOT NULL,
  sha256      CHAR(64) NOT NULL,
  payload     JSONB NOT NULL,
  counts      JSONB NOT NULL,          -- skuCount / stockRows / inboundOrders / ...
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  TEXT NOT NULL DEFAULT 'workbuddy',
  active      BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (date, version)
);
CREATE UNIQUE INDEX restock_snapshots_one_active_per_date
  ON restock_snapshots(date) WHERE active;

CREATE TABLE restock_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_id BIGINT REFERENCES restock_snapshots(id),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE restock_files (
  id          BIGSERIAL PRIMARY KEY,
  snapshot_id BIGINT REFERENCES restock_snapshots(id),
  ref_type    TEXT NOT NULL CHECK (ref_type IN ('snapshot','sku','inbound','container')),
  ref_id      TEXT NOT NULL,
  name        TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',
  size        BIGINT NOT NULL,
  sha256      CHAR(64) NOT NULL,
  path        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ref_type, ref_id, name)
);
```

- 写入事务：校验 → 计算规范化 JSON 的 sha256 → 比较 / 加锁（`SELECT ... FOR UPDATE` on state）→ 插入新版本或置 active → 更新 `restock_state.current_id` 与 `version`。
- 同日修订保留旧版本行（`active=false`）做追溯，或按 Codex 习惯物理替换；两种都可接受，但对外 `version` 必须单调且 `id` 唯一。
- `date` 小于当前生效日期 → 409；等于且内容相同 → unchanged；大于当前 → 新日期。
- 规范化：Go 解析后重新序列化（键排序、无多余空白）计算 sha256，与客户端约定一致（客户端按同一规则或直接提交后以回执为准）。
- `counts` 字段：`skuCount`、`stockRows`、`inboundOrders`、`inboundPending`（`status=1` 单数）、`outboundDailyRows`、`vessels`、`purchases`、`boxSpecs`。

## 4. API 实现要点

1. 路由与状态码严格按 [05-rest-api.md](05-rest-api.md) 第 5、6 节；`/api/v1/*` 统一 JWT 校验，`/api/v1/openapi.json`、`/api/state`、`/api/health` 不校验。
2. JWT：只接受已登记公钥验证的 `EdDSA`/`JWT`，`iss=workbuddy`、`aud=pangu-restock:snapshots`、`exp−iat≤120`、`iat≤now+15`、`exp>now`；`Authorization` 长度上限 2048。
3. `PUT` / `POST validate` 共用同一校验器；校验器与 `schemas/snapshot.schema.json` 保持一致：必填、类型、唯一键、引用完整性、日期、数值范围、`transferPolicy` 约束、50 MiB 上限。错误体带 `fields[]`（path + message）。
4. ETag：`ETag: "<id>"`（带双引号）；`If-Match` 缺失（且同日已有截面）→ 428；不匹配 → 412。
5. 附件：multipart 限额与字段校验（允许扩展名、文件名包含 `refId`、`label ≤ 96` UTF-8 字节、`refId` 必须存在），落盘文件名用 `{id}` 或 sha256，避免路径穿越；同 ref 同名不同内容 → 409；返回元数据与回执。
6. `GET /api/state`：返回 `{version,id,date,sha256,dataset}`，`Cache-Control: no-store`；空库返回 `dataset:null`。
7. 请求体限制读取器（超过 50 MiB 立即 413），日志不记录 payload、JWT、附件内容；仅记录 id/日期/计数/sha256。
8. `/api/v1/openapi.json` 直接输出仓库 `openapi.json`；`/api/health` 做数据库 ping。

## 5. 前端托管与站点

- Nginx：`/restock/` → `web/` 静态；`/restock/api/` → Go 服务；同源部署，前端 fetch 相对路径 `./api/state` 与 `./api/v1/...`（不要硬编码域名）。
- 静态资源缓存策略按内容哈希文件名由构建决定；HTML 不缓存。
- ECharts 本地打包进 `web/assets/vendor/`，不引用公网 CDN。
- 若提供管理页（可选），沿用 Nginx 认证 + 管理员白名单，仅只读；本期不要求。

## 6. 测试与验收（Codex）

- 单元测试：校验器、sha256 规范化、ETag/428/412/409、幂等、附件冲突、大小/类型边界。
- 集成测试：独立测试库（`pangu_restock_test_*`）与临时签名密钥；用 `examples/snapshot.example.json` 跑：validate → PUT 201 → 同内容 PUT unchanged → 修改后无 If-Match 428 → 带正确 If-Match 200 → 旧版本 412 → 昨天日期 409 → 附件 201/重试 200/冲突 409。
- 不得向生产库写测试数据；测试不依赖公网。
- 提供 `tests/client.py`（WorkBuddy 提交脚本）与 `tests/fixture.json`（合成截面）接口，最终以实际返回校准。

## 7. 需要 Codex 确认的问题

1. 端口 18132 是否可用；域名/证书是否同 shipping 一张证书。
2. 数据库账号名、备份路径与保留策略；`restock_state.version` 是否与当前截面 version 同步递增。
3. 同日修订：保留历史版本（推荐）还是覆盖替换；若保留，`GET /api/v1/snapshots/{date}` 默认返回最新 active 版本，ETag 用该版本 `id`。
4. 附件目录与单文件配额是否 50 MiB；是否允许下载原件（本期页面只需元数据）。
5. 认证公钥的配发方式（沿用 WorkBuddy 现有 Ed25519 公钥，由服务器登记）。
6. 是否提供 `GET /api/v1/snapshots?limit=` 历史列表（前端暂不需要，提交脚本核对用）。
