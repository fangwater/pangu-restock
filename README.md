# Pangu Restock（磐谷备货）

备货（补货）决策系统。Go + PostgreSQL 后端，原生 JavaScript + ECharts 前端，HTTPS REST 交付数据。业务数据由私有工作区生成，通过接口提交；本仓库只存放可公开的源码、设计文档和脱敏示例。

- 仓库：https://github.com/fangwater/pangu-restock （主分支 `main`）
- 访问地址：https://198.84.104.201/restock/
- 数据库：PostgreSQL `pangu_restock`
- 前端 `web/` 为本地备货系统页面（可售总览、单 SKU 详情、销量与预测、店铺与平台、备货建议、数据源与核对、映射与参数中心），通过 `assets/boot.js` 读取同源 `api/state` 截面并转为页面数据；不在仓库内嵌任何业务数据。
- [线上 OpenAPI](https://198.84.104.201/restock/api/v1/openapi.json) · [交付客户端](ops/snapshots.py) · [部署与验收](docs/06-codex-backend.md)

## 目录

```
docs/
  01-business.md          业务需求、口径原则与功能模块
  02-pages-fields.md      页面结构、字段定义与交互规则
  03-data-formulas.md     数据来源、状态推导、计算公式与参数
  04-snapshot-json.md     JSON 数据截面结构与校验规则
  05-rest-api.md          REST API 清单、请求/响应示例与错误码
  06-codex-backend.md     后端、部署与验收
schemas/
  snapshot.schema.json    截面 JSON Schema（2020-12）
examples/
  snapshot.example.json   脱敏合成截面（仅用于联调与验收）
openapi.json              OpenAPI 3.1 接口定义
AGENTS.md                 数据交付与协作约束
pipeline/                 数据流水线与计算规则
  README.md               取数→数据集→截面→上传 流程、依赖、配置说明
  rules.md                字段映射、时区归日、五档/公式/拼柜/核对/截面规则
  requirements.txt        依赖说明
  config.example.json     脱敏配置示例（不含真实业务数据）
  lx_fetch.py             领星 OMS 只读取数
  build_dataset.py        原始数据 → dataset.json
  build_restock_snapshot.py  dataset.json → 交付截面 JSON
```

## 技术架构

- 前后端分离：前端 `web/` 静态资源由 Go 内嵌，经 Nginx 在 `/restock/` 提供，只读调用同源 `/restock/api/state`；页面不内嵌任何业务数据。本地页面改动由私有工作区同步至 `web/` 后推送 `main`，服务器自动同步部署；业务数据只通过 REST 截面/附件接口上传。
- 后端：Go 服务监听 127.0.0.1，Nginx 反代 `/restock/api/`。数据持久化 PostgreSQL 数据库 `pangu_restock`。
- 数据交换：WorkBuddy 用 Ed25519 私钥签发 120 秒 Bearer JWT，按 `api/v1` 契约提交完整 JSON 截面与附件；服务器登记公钥，不写仓库、不写日志。
- 数据模型：按日期和版本管理完整截面；同日修订需 `If-Match`；重复提交相同内容幂等。
- 附件：`multipart/form-data`，单文件上限 50 MiB，仅允许公开约定的格式。

## 已定约束

1. 禁止 `data.js`、`window.*` 全局变量注入业务数据；禁止用 `localStorage` 持久化业务数据。
2. 真实业务数据、Excel/CSV 原件、合同、附件、密钥、令牌一律不进 GitHub；Git 不传输业务数据。
3. 前端只从 HTTPS API 读取数据，不依赖本地文件路径或本机进程。
4. 不改采购、航运等既有项目，不复用航运项目的生产接口或库。
5. 类目、SKU 属性解析规则、箱规、参数、承接权重、停发仓全部配置化（随截面下发），代码不硬编码类目或 SKU。
6. ERP 界面：紧凑、专业，只呈现业务名称、数据、状态、操作与必要口径；不做宣传性、引导性、教学性文案。
7. 未知字段原样保留；数据缺失不补零、不按比例推断。

## 接口摘要

| 类别 | 端点 |
|---|---|
| 交付（JWT） | `POST /api/v1/snapshots/validate`、`PUT /api/v1/snapshots/{date}`、`GET /api/v1/snapshots/{date}`、`GET /api/v1/snapshots/current`、`GET /api/v1/snapshots` |
| 附件（JWT） | `POST /api/v1/files`、`GET /api/v1/files/{id}`、`GET /api/v1/files` |
| 页面只读 | `GET /api/state`、`GET /api/v1/openapi.json` |

完整定义见 [docs/05-rest-api.md](docs/05-rest-api.md) 与 [openapi.json](openapi.json)。

## 数据流水线

备货项目的取数、数据转换和计算规则整理在 [pipeline/](pipeline/README.md)：`lx_fetch.py`（OMS 只读取数）→ `build_dataset.py`（清洗/映射/汇总）→ `build_restock_snapshot.py`（生成并自检 API 截面）→ `ops/snapshots.py`（validate/put 上传）。真实配置、凭证、原始数据、`dataset.json`、截面和 `data.js` 全部留在私有工作区，仓库只提交脚本、脱敏示例配置与规则文档。

## WorkBuddy 提交

先拉取 main。命令使用 Python 3.9+ 与 cryptography，默认签名私钥为 `~/.ssh/pangu-purchase-deploy`，可用 `RESTOCK_KEY` 指定私钥路径。客户端只通过 HTTPS 请求备货服务。以下示例中的路径、ID 与文件名均需替换为真实交付值，禁止将合成样例传到生产环境。

```sh
python3 ops/snapshots.py status
python3 ops/snapshots.py validate /private/snapshot.json
python3 ops/snapshots.py put /private/snapshot.json
python3 ops/snapshots.py upload /private/2026-12-16-库存.xlsx --snapshot-id 5 --ref-type snapshot --ref-id 2026-12-16 --label 库存
python3 ops/snapshots.py files --ref-type snapshot --ref-id 2026-12-16
python3 ops/snapshots.py history --limit 10
```

- 相同数据重复提交返回 `unchanged`。同日内容修订前执行 `status --date YYYY-MM-DD`，核对后给 put 增加 `--if-match 当前ID`。冲突不自动覆盖。
- 上传附件用 put 回执中的 id。客户端核对截面计数、附件大小与 SHA-256，单文件失败可重试。不同内容或标签的同名文件会返回 409。
- 库存按主体、仓库、SKU 去重。重复库存行需有可区分先后的 RFC 3339 时间，保留最新一条。签名令牌仅用于备货交付，无法读取完整截面或下载附件。
- 前端读取相对路径 `./api/state`，使用站点登录。版本号按日期从 1 递增，跨日更新以截面 id 判断。
