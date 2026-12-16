# 协作约束（AGENTS）

## 数据交付

- 业务数据只在私有工作区生成完整 UTF-8 JSON 截面，通过 [HTTPS REST API](https://198.84.104.201/restock/restock/api/v1) 提交；禁止写入脚本、静态资源、Git 仓库、服务器目录或以聊天附件外传。
- 客户端使用本机已登记的 Ed25519 私钥签发短时 JWT（iss=workbuddy，aud=pangu-restock:snapshots，有效期不超过 120 秒）。私钥、令牌、生产数据不得出现在仓库、日志、提交历史。
- 提交顺序：`GET /snapshots/current` → `POST /snapshots/validate` → `PUT /snapshots/{date}`（同日修订带 `If-Match`，缺失先查当前 id，冲突不自动覆盖）→ 核对回执的 date、skuCount、outboundDailyRows 等计数。
- 截面是完整快照，不接受增量、脚本、注释、BOM。上限 50 MiB。未知字段原样保留，金额与数量不改写单位。
- 附件逐个上传，字段 `snapshotId`、`refType`、`refId`、`label`、`file`；上传后核对回执的 `size` 与 `sha256`。失败项单独重试。
- 前端数据来自同源 `GET /api/state`，不得内嵌数据文件，不得用 `localStorage` 保存业务数据。

## 代码

- 任何改动先在 `main` 上提交并推送；部署由服务器从 `main` 自动同步构建，不通过 Git/SSH/SCP 传输业务数据。
- 只改本仓库；不修改 `pangu-shipping`、采购、海运费等其他项目，不调用它们的生产接口写入备货数据。
- 类目、属性解析规则、承接权重、停发仓、参数全部随截面配置下发；代码中不得出现具体类目名、SKU 编码或仓库硬编码逻辑。
- 验收只用 `examples/` 合成截面和独立测试库（库名以 `pangu_restock_test_` 开头），严禁向生产库写测试数据。
