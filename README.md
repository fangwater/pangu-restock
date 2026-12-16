# Pangu Restock（磐谷备货）

备货（补货）决策系统。Go + PostgreSQL 后端，原生 JavaScript + ECharts 前端，HTTPS REST 交付数据。业务数据由私有工作区生成，通过接口提交；本仓库只存放可公开的源码、设计文档和脱敏示例。

- 仓库：https://github.com/fangwater/pangu-restock （主分支 `main`）
- 计划访问地址：https://198.84.104.201/restock/
- 数据库：PostgreSQL `pangu_restock`
- 当前阶段：**业务设计与接口契约**，正式开发与数据上传待与 Codex 对齐后开始。
- 本目录 `pangu-restock/` 即仓库根目录内容（设计文档、接口契约、脱敏示例）。

## 目录

```
docs/
  01-business.md          业务需求、口径原则与功能模块
  02-pages-fields.md      页面结构、字段定义与交互规则
  03-data-formulas.md     数据来源、状态推导、计算公式与参数
  04-snapshot-json.md     JSON 数据截面结构与校验规则
  05-rest-api.md          REST API 清单、请求/响应示例与错误码
  06-codex-backend.md     需要 Codex 完成后端/部署事项
schemas/
  snapshot.schema.json    截面 JSON Schema（2020-12）
examples/
  snapshot.example.json   脱敏合成截面（仅用于联调与验收）
openapi.json              OpenAPI 3.1 接口定义
AGENTS.md                 数据交付与协作约束
```

## 技术架构

- 前后端分离：前端 `web/` 静态资源由 Nginx 在 `/restock/` 提供，只读调用同源 `/restock/api/state`；页面不内嵌任何业务数据。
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

## 当前状态

- 当前仅完成业务设计与接口契约；服务器、数据库、域名目录、证书和接口**尚未配置**，待 Codex 对齐并实现。
- 本文档中的地址、路径、字段是约定的契约草案；**接口未上线前不得调用**。
- 正式开发前先与 Codex 对齐 `docs/06-codex-backend.md` 与 OpenAPI；联调只用 `examples/` 的合成数据，禁止向生产接口写测试数据。
