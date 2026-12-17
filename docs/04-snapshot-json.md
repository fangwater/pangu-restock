# 04 JSON 数据截面结构

截面是某一业务日期的**完整**业务数据对象（UTF-8 JSON，上限 50 MiB），一次提交即全量替换。不接收增量、脚本、注释、BOM、尾随逗号；未声明的字段原样保存不参与计算。机器可读 Schema 见 [schemas/snapshot.schema.json](../schemas/snapshot.schema.json)，合成样例见 [examples/snapshot.example.json](../examples/snapshot.example.json)。

## 1. 顶层结构

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `date` | string `YYYY-MM-DD` | 是 | 业务日期，必须等于 PUT 路径日期 |
| `meta` | object | 是 | 生成时间、截止日、来源、规则版本 |
| `config` | object | 是 | 类目、仓组、参数、属性规则、转嫁策略（全部配置） |
| `skus` | array | 是 | SKU 主数据 |
| `stock` | array | 是 | 仓 × SKU 快照 |
| `inboundOrders` | array | 是 | 入库单与逐 SKU 明细 |
| `outboundDaily` | array | 是 | 仓组 × SKU × 日出库 |
| `outboundPlatformDaily` | array | 否 | 仓组 × 平台 × 日出库 |
| `vessels` | array | 否 | 海运柜期 |
| `purchases` | array | 否 | 采购发运证据 |
| `boxSpecs` | array | 否 | 箱规 |
| `issues` | array | 否 | 生成端已识别的对账/预警条目 |
| `quality` | array | 否 | 数据质量清单 |

`meta`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `generatedAt` | string date-time | 生成时间（ISO 8601，含时区） |
| `cutoffDate` | string date | 最近完整周六（计算基准） |
| `generator` | string | 生成程序标识与版本 |
| `ruleVersion` | string | 口径/规则版本 |
| `sources[]` | array | `{code, name, api, scope, status, fetchedAt}`；`status`: `ok`/`partial`/`missing` |
| `unconnectedSubjects[]` | array | `{name, note}` 未接入主体提示 |

`config`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `categories[]` | array | `{id, name, order}` 类目字典 |
| `warehouses[]` | array | `{code, name, group, timezone}` 仓代码 → 仓组、时区 |
| `groups[]` | array | `{key, order, timezone, leadTime{prep, sea, port2pick, pick2shelf}, stopShip, ports[]}` |
| `transferPolicy` | object | `{stoppedGroups[], targets[{group, ratio}]}` |
| `params` | object | 见 03 文档第 10 节 |
| `seasonFactors[]` | array | 可选 `{categoryId, month, factor}`，缺省 1 |
| `attributes` | object | 配置化解析规则：`packPattern`、`hookPattern`、`colorDict[]`、`categoryRules[]`、`sizePattern`、`substituteRule{}` |
| `platforms[]` | array | `{code, name}` 平台字典（可空） |
| `shopEnabled` | boolean | 是否接入店铺维度对照 |

## 2. 业务集合字段

### `skus[]`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `sku` | string | 是 | 唯一 SKU 编码（主键） |
| `name` | string | 否 | 商品名（原始名不改写） |
| `categoryId` | string | 是 | 必须存在于 `config.categories` |
| `pack` | integer | 是 | 每销售包装装数（>0） |
| `color` | string | 否 | 颜色 |
| `hookCount` | integer | 否 | 挂钩/夹子数量 |
| `hookText` | string | 否 | 挂钩描述 |
| `size` | string | 否 | 尺寸（如 `45cm`） |
| `capacityL` | number | 否 | 容量（L），仅适用品类 |
| `lifecycle` | enum | 是 | `active` / `clearance` / `discontinued` / `new` / `pending` |
| `boxSpecId` | string | 否 | 对应 `boxSpecs[].id`；空则拼柜待核 |
| `substituteMain` | string | 否 | 主品 SKU 编码；副品填写，主品与普通 SKU 为空 |
| `manualDaily` | number | 否 | 人工日均覆盖值；不填按公式计算 |

### `stock[]`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `sku` | string | 是 | 必须存在于 `skus` |
| `warehouseCode` | string | 是 | 必须存在于 `config.warehouses` |
| `subject` | string | 是 | 库存主体编码（如 `YL`/`YC`） |
| `available` | integer ≥0 | 是 | 可用库存 |
| `locked` | integer ≥0 | 是 | 锁定占用 |
| `transit` | integer ≥0 | 否 | 接口在途量（交叉验证用，不作为头像） |
| `operateTime` | string | 否 | 快照时间 |

唯一键：`(subject, warehouseCode, sku)`；同键多条时取 `operateTime` 最新一条。

### `inboundOrders[]`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `inboundNo` | string | 是 | 入库单号（主键） |
| `warehouseCode` | string | 是 | 目标仓 |
| `group` | string | 是 | 仓组 key；必须存在于 `config.groups` |
| `status` | integer | 是 | `1` 待到货 / `2` 部分收货（明细 received 必填，仅未收数量计在途） / `4` 已上架 / `5` 已取消 |
| `transitState` | enum | 是 | `待定船` / `已定船待装柜` / `在途` / `已到港未收货` / `已上架` / `已取消`（生成端按 03 文档推导） |
| `expectedDate` | string date | 否 | 预计到仓日（可空） |
| `portEta` | string date | 否 | 预计到港日 |
| `etd` | string date | 否 | 柜开船日 |
| `receivedAt` | string date | 否 | 收货完成日 |
| `shelvedAt` | string date | 否 | 上架完成日 |
| `containerNo` | string | 否 | 柜号（柜级核对键） |
| `vessel` | string | 否 | 船名航次 |
| `pod` | string | 否 | 目的港 |
| `qty` | integer ≥0 | 是 | 整单数量（Σ lines） |
| `purchaseQty` | integer ≥0 | 否 | 采购侧同柜套数（核对用） |
| `confidence` | enum | 否 | `高` / `中` / `低` |
| `lines[]` | array | 是 | `{sku, qty}`；`sku` 必须在 `skus` 内，`qty>0` |

### `outboundDaily[]`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `date` | string date | 是 | 仓本地时区归日，≤ `date` |
| `group` | string | 是 | 仓组 key |
| `sku` | string | 是 | SKU 编码 |
| `qty` | integer ≥0 | 是 | 当日已出库套数 |

唯一键：`(date, group, sku)`；同一键只保留一条。

### `outboundPlatformDaily[]`

`{date, group, platformCode, qty}`；`platformCode` 为原始编码，名称从 `config.platforms` 查；未匹配时页面显示编码。

### `vessels[]`

`{containerNo, blNo?, pod?, etd?, eta?, vessel?, voyage?, source?, status?}`；`containerNo` 唯一。

### `purchases[]`

`{containerNo, contractNo?, category?, pack?, qty, unit?, supplier?}`；`qty` 为已确认销售套数。同柜可多行。

### `boxSpecs[]`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 主键 |
| `name` | string | 规格名 |
| `innerLengthCm`/`innerWidthCm`/`innerHeightCm` | number | 内箱三边（cm） |
| `innerVolumeM3` | number | 内箱体积（m³，>0） |
| `perInnerBox` | integer | 每内箱销售包装数（默认 1） |
| `source` | string | 来源说明 |

### `issues[]`

`{code, level, scope, ref, message}`；`level`: `info` / `warn` / `error`；`scope`: `snapshot` / `sku` / `container` / `inbound`。

### `quality[]`

`{item, level, detail, handling}`；`level`: `high` / `medium` / `low`。

## 3. 校验规则（`validate` 与 `PUT` 共用）

1. 顶层键为合法 JSON 对象；必填字段齐全；`date` 与路径一致（validate 使用 body 内 `date` 或可选 query）。
2. 日期均为 `YYYY-MM-DD`；`outboundDaily[].date ≤ date`；`meta.cutoffDate` 为 `date` 之前最近的周六且不晚于 `date-1`。
3. 主键唯一：`skus.sku`、`inboundOrders.inboundNo`、`vessels.containerNo`、`boxSpecs.id`；引用完整：`stock.sku`、`stock.warehouseCode`、`inbound.lines[].sku`、`outboundDaily.sku/group`、`skus.boxSpecId`、`config.warehouses.group`。
4. 数值：`available/locked/qty ≥ 0`；`pack ≥ 1`；`perInnerBox ≥ 1`；不允许 `NaN`/`Infinity`/字符串数字。
5. 同一唯一键不得重复（`stock` 由服务端按 `operateTime` 取最新；`outboundDaily` 出现重复键 → 422）。
6. `config.transferPolicy.targets[]` 的 `ratio` ∈ (0,1]，且不包含停发仓；`stoppedGroups` ⊆ `config.groups[].key`。
7. 大小：序列化后 ≤ 50 MiB；Content-Type 必须 `application/json`（UTF-8）。
8. 校验失败不落库，返回首个或逐字段错误列表。

JSON Schema 中未列出的字段允许出现（`additionalProperties: true`），服务端原样保存。
