# 备货数据转换与计算规则

本文件把备货项目的数据来源、清洗转换、状态推导、计算口径和截面生成整理在一处。  
实现对应两段代码：

- **数据流水线（Python）**：`lx_fetch.py` → `build_dataset.py` → `build_restock_snapshot.py`
- **页面计算引擎（浏览器 JS）**：`web/assets/engine.js`（需求/头寸/推演/建议/拼柜的运行期计算）

更细的字段级公式与字段定义见 `docs/03-data-formulas.md`、`docs/04-snapshot-json.md`。所有口径参数、类目/仓组/属性映射均由私有配置文件下发，不在代码中硬编码。

---

## 1. 数据来源与取数

| 数据 | 接口 / 文件 | 关键字段 | 输出 |
|---|---|---|---|
| 库存 | 领星 OMS `POST /openapi/v1/integratedInventory/pageOpen` | 主体、`whCode/whName`、`sku/productName`、`productStockDtl.availableAmount/lockAmount/transportAmount`、`operateTime` | `inventory.json` |
| 入库单 | `inboundOrder/pageList` + `inboundOrder/detail`（每批 ≤50 单） | `inboundOrderNo`、`whCode`、`status`、`expectedDate`、`receivedEndTime/shelfEndTime/orderCreateTime`、`remark/referOrderNo/trackingNo`、`inboundSkuVOList[].sku/quantity/receivedQuantity` | `inbound.json` |
| 出库单 | `outboundOrder/pageList`（`timeType=orderCreateTime` 与起止时间同时传）+ `outboundOrder/detail`（每批 ≤50 单） | `outboundOrderNo`、`status=3`、`whCode`、`outboundTime/orderCreateTime`、`salesPlatform`、`products[].sku/qty` | `outbound_list_*.json`、`outbound_detail_*.jsonl` |
| 海运柜期 | Pangu 海运 DS `HEADWAY` 数据集（JS：`window.HEADWAY = {...}`） | `shipments[]` 与 `pending[]` 的 `container/bl/pod/podShort/etd/eta/vessel/voyage/carrier/status` | 由 `build_dataset.py` 直接读取 |
| 采购发运证据 | 采购模块发运证据 JSON（`entries[]`） | `containerId`、`contractId`、`category`、`pack`、`quantitySalesPacks`、`supplier`、`shipmentQuantityStatus` | 由 `build_dataset.py` 直接读取 |
| 采购箱规 | 采购箱规 JSON（`[{id,name,innerCm,innerVolumeM3,container70M3InnerBoxes,...}]`） | `name`、`innerCm`、`innerVolumeM3`、`container70M3InnerBoxes` | 由 `build_dataset.py` 读取，`build_restock_snapshot.py` 转 `boxSpecs[]` |

### 1.1 OMS 鉴权

- `authcode = HMAC_SHA256(appSecret, appKey + compact_sorted_json(data) + reqTime)`，十六进制小写，放 query；
- body：`{"appKey": appKey, "reqTime": reqTime, "data": data}`；
- 凭证只从环境变量读取，环境变量名由配置 `fetch.accounts[].key_env/secret_env` 指定；不写入文件、不打印、不进仓库；
- 分页必须用 `page` / `pageSize`；retry 仅对 500/502/503 与网络错误重试，其余业务码直接返回。

---

## 2. 数据转换（`build_dataset.py`）

### 2.1 库存

- 唯一键：`(subject, warehouseCode, sku)`；同键多条时取 `operateTime` 最大的一条（不是相加）；`operateTime` 为空按空串比较；
- 仅处理配置 `warehouses` 中出现的仓代码；未配置仓直接跳过；
- 同一 SKU × 仓组（仓 → 仓组由配置决定）累加 `available / lock / transport`；
- 未在库存接口出现但出现在入库单或出库单的 SKU 仍进入 SKU 目录（库存为 `null`，不补零）。

### 2.2 入库单与批次

- 只保留 `inboundSkuVOList` 非空的入库单；`qty = Σ lines.qty`（单头数量与明细合计必须一致）；
- `group` 由仓库映射得到，未映射标 `待核`；
- 柜号：在 `remark + referOrderNo + trackingNo` 中按配置正则（默认 `\b([A-Z]{4}\d{7})\b`）取第一个匹配；
- 船名航次：按配置正则从 `remark` 提取（默认 `([A-Z][A-Z ]{3,}?)\s*[/ ]\s*(\d{2,4}[A-Z]?\d*E?)`），写成 `船名 / 航次`；
- 预计到港日 `portEta`：按配置正则解析 `预计到港 M.D` / `M月D日`；年份按业务日期修正跨年（月份比业务月早半年以上则顺延一年）；解析失败留空；
- `vesselEta / vesselEtd` 来自柜号匹配到的海运柜期；无匹配则为空；
- `pod` 优先取柜期目的港，否则按仓组取 `inbound_rules.pod_by_group`；
- `statusName`、`purchaseQty`（同柜采购发运证据已确认套数合计；无柜号时为空）、`lines[].received` 原样保留；
- 入库单按 `expected` 升序（空值排最后）。

### 2.3 出库与归日

- 只取 `status=3`（已出库）的单；多段明细文件合并时按 `outboundOrderNo` 全局去重（先出现者生效）；
- 时间取 `outboundTime`（缺则 `orderCreateTime`），按 **来源时区（默认 Asia/Shanghai）解析后，换算为仓所在时区日期**（`warehouses[].timezone`）：美东/亚特兰大 ET、休斯顿 CT、美西 PT；
- 每个商品行 `qty` 累加到 `(业务日期, 仓组, SKU)` 与 `(平台编码, 仓组)`；平台取 `salesPlatform`，空值记 `未知`；数量缺失或为 0 的行跳过；
- 一张单只要有任意有效行，就记入已出库单数；`outboundRange = [最早归日, 最晚归日]`；
- 不做增量；每次用全量/多段明细得到完整日出库与平台结构。

### 2.4 海运柜期

- 先取 `shipments[]` 再取 `pending[]`，按 `container` 去重，空柜号跳过；
- `shipments[]` 的 `src` 取配置 `vessels_rules.shipped_src`，`pending[]` 的 `status/src` 取 `pending_status/pending_src`；
- `etd/eta` 仅取前 10 位日期；`pod` 取 `podShort` 优先、否则 `pod`。

### 2.5 采购发运

- 遍历 `entries[]`，仅保留 `quantitySalesPacks` 有值的行；字段映射到 `container/contract/category/pack/qty/supplier/status`；
- 同柜多条允许；同柜合计用于入库单 `purchaseQty` 与柜级核对；
- `purchases[]` 只包含已确认销售套数的条目；完整证据条数另记入数据质量说明。

### 2.6 SKU 解析（全部由配置驱动）

1. 用 `sku_rules.family_pattern` 匹配 SKU 编码：家族前缀、可选挂钩段、装数、剩余部分；匹配失败返回 `sku_rules.unparsed`（类目标 `待核`，不猜测）；
2. 家族 → 类目/fam 由 `sku_rules.families` 映射；
3. 剩余部分用 `size_pattern` 提取尺寸（转小写，如 `45cm`），去掉尺寸后缀与连字符后按 `color_map` 转中文颜色；命中 `empty_colors`（如 `S`、`-`、空）则颜色留空；
4. 挂钩：优先从商品名按 `name_hook_pattern`（默认 `+Npcs Clasps`）覆盖覆盖挂钩数；否则由 SKU 挂钩段生成 `hook_text`（`带N个挂钩`）；都没有记 `hook_default`（`未注明`）；
5. 箱规：`box_map` 以 `家族|装数`（如 `HD|50`）匹配箱规名称；未匹配则箱规字段为空并说明 `box_missing_basis`，**不硬配**；
6. 每个 SKU 的 `stock` 是按配置仓组逐个列出的 `{avail, lock, trans}` 或 `null`。

### 2.7 数据质量

`quality[]` 由配置 `quality_rules` 模板生成，模板占位符：`{no_box}`、`{evidence}`、`{purchases}`、`{inbound}`、`{count}` 等。默认包含：

- 箱规未匹配 SKU 数（仅当存在时）；
- 出库按仓时区归日说明；
- 仓代码归并说明（如一个仓组对应多个仓代码）；
- 采购证据覆盖（总证据条数 vs 有确认套数条数）；
- 入库单历史深度说明；
- 待到货入库单缺柜号数（仅当存在时）。

---

## 3. 页面计算规则（`web/assets/engine.js`）

数据口径为 **SKU 全仓合计优先，再分仓下钻**；任一仓都能发全美，分仓只用于下钻与落地承接，避免用单仓需求放大偏差。

### 3.1 参数（`defaults`）

| 参数 | 默认 | 含义 |
|---|---|---|
| `demandWindow` | 30 | 基线完整日窗口 |
| `trendWindow` | 7 | 趋势完整周天数（固定 7） |
| `trendCapPct` | 30 | 趋势因子封顶 ±% |
| `minDailyForTrend` | 1 | 日均低于该值不启用趋势放大 |
| `anchorWindow` | 7 | 断货还原锚值窗口（有效日） |
| `soldOutValidDays` | 3 | 连续无出库 ≥ 该值认定断货 |
| `coverage` | 30 | 覆盖期（天） |
| `pad` | 15 | 安全垫（天） |
| `shipBuffer` | 3 | 发运缓冲（天） |
| `containerVolume` | 70 | 整柜理论可用容积（m³） |
| `tolerancePct` | 5 | 核对容差（%） |
| `projectionDays` | 120 | 页面展示窗口（天） |
| `freeRent` | 60 | 免租期（天，提示用） |
| `newProductDays` | 60 | 新品保护期（天） |
| `transferPolicy` | 停发仓 6:4 转承 | 停止发货的仓组及其份额转嫁目标 |

### 3.2 完整周与统计窗口

- `TODAY = meta.today`；`cutoffDate` 为不晚于 `TODAY - 1` 的最近周六（若 `TODAY` 是周六则取上周六）；
- `week1 = [cutoff-6, cutoff]`，`week2 = [cutoff-13, cutoff-7]`；
- `baseWindow = [cutoff-29, cutoff]`（30 个完整自然日）；今天与未结束的本周不进入统计。

### 3.3 需求日均

**分仓组（`dailyAvg(group)`）**：

```
base      = Σ 出库(baseWindow) / demandWindow
last7avg  = Σ 出库(week1) / 7
prev7avg  = Σ 出库(week2) / 7
trend     = clamp(last7avg / prev7avg, 1 - cap, 1 + cap)   # base<minDailyForTrend 或 prev7avg=0 → 1
season    = 类目×月份季节因子（未配置 = 1）
forecast  = base × trend × season
```

**全仓（`dailyAvgAll`）**：先把各仓组出库合并为全仓按日出库，再用同一公式；断货还原只作用于全仓口径：

- 触发：全仓可售 = 0、有最后出库日 `lastSale`、且 `TODAY - lastSale ≥ soldOutValidDays`；
- 锚值 `anchor = 出库[lastSale-6, lastSale] 合计 / 7`（或有效日窗口口径）；还原后 `base = anchor`、`trend = 1`、`forecast = anchor`；
- 原始出库始终保留，不覆盖；无出库记录为 `待核`；近 60 天无出库的 SKU 在销量预测表隐藏并计数；
- `manualDaily`（人工日均覆盖）存在时直接作为 forecast，trend=1，不计趋势。

### 3.4 在途五档、头寸

- 入库单状态：`1` 待到货、`4` 已收货已上架、`5` 已取消；
- 五档判定（生成端写入 `transitState`，页面只读；运行期 `engine.js` 对批次同样推导）：
  1. `status=5` → **已取消**，剔除；
  2. `status=4` → **已上架**，并入现货，不计在途；
  3. `status=1` 且到港日（`portEta` 或 `vesselEta`）≤ 当天 → **已到港未收货**；
  4. `status=1` 且 `vesselEtd` ≤ 当天（或已有开船）→ **在途**；
  5. 其余 → **已定船待装柜**；采购有发运但本期无入库单的柜只作计划展示（待定船），不计头寸；
- 置信度：已上架 → 高；待到货且有日期 → 中；已定船待装柜且无 ETA/无船期 → 低；
- 到仓日 `arrive`：优先入库单 `expectedDate`，否则 `vesselEta + port2pick + pick2shelf`；都缺为空；
- 单仓组头寸：`available = max(0, Σ avail - Σ lock)`；`inTransit = Σ 计入的待到货 lines.qty`；`position = available + inTransit`；
- 全仓 = 各仓组之和；`nearest` = 计入批次中最早到仓日；`byStatus` 按五档汇总。

### 3.5 可售天数、断货推演

```
coverDays   = available / forecast        # 可售天数（不含在途）
coverAll    = position / forecast         # 含在途天数
```

按日推演至 `max(projectionDays, 730)` 天（从 `TODAY` 开始）：

```
qty = position
每日: qty += 当日到仓量; qty -= forecast（仅 forecast>0）; 若 qty<0 累计 gap 并置 0
若 forecast>0 且 qty<=0（i>0）→ 记断货日，连续日期合并为断货窗口 {start,end,days}
```

输出 `firstStockout`、`windows[]`、`stockOutDays`、`gap`、`beyond`（首断超出 `projectionDays` 窗口）；展示窗口内不断货时，把 730 天模拟的首断日作为预计售完日。

### 3.6 承接权重与补货建议

- 各仓组权重 `raw[g] = forecast_g`（近 30 天分仓日均，仅 >0 的组）；`w[g] = raw[g] / Σ raw`；总量为 0 时使用默认 6:4（美东/休斯顿）；
- 停发仓组（`transferPolicy.stoppedGroups`）：该仓权重置 0，其原权重按 `targets[].ratio` 转给承接仓（默认 6:4）；
- 加权提前期 `Lw = Σ w[g] × L(g)`，其中 `L(g) = prep + sea + port2pick + pick2shelf`；
- `target = forecast × (Lw + coverage + pad)`；
- `gapBefore`：当前到最近到仓日之间断货窗口天数 × forecast；
- `suggestRaw = max(0, target - position, gapBefore)`；`suggest = ceilTo(suggestRaw, pack)`（按销售包装装数向上取整）；
- `latestShip = firstStockout - round(Lw) - shipBuffer`；`arriveBy = latestShip + round(Lw)`；
- 紧急度：`firstStockout ≤ TODAY` → 已进入断货窗口；`latestShip < TODAY` → 发运日已过；`firstStockout - TODAY ≤ 30` → 30 天内断货；其余 → 正常；无断货 → 窗口内不断；清仓/停售不出建议（`suggest = null`）；
- 分仓落地：`suggest_g = round(suggest × w[g])`，只保留 `w[g] > 0` 的仓组。

### 3.7 拼柜

- 按目的仓/仓组汇总 `volume(g) = Σ suggest_g × innerVolumeM3(sku)`；
- `containers(g) = max(1, ceil(volume / containerVolume))`（默认 70 m³）；
- `fillRate = volume / (containers × containerVolume)`；
- 箱规缺失的 SKU 不计体积、该组标「待箱规」；`perInnerBox` 默认 1（1 内箱 = 1 销售包装）；结果仅为建议，不锁定采购执行。

### 3.8 主副 SKU

- 规则：同 `categoryId + pack + color` 内 `hookCount` 最大为主品；`hookCount` 较小者 `substituteMain = 主品 SKU`；
- 副品判定：`position = 0` 或 `coverDays < 3` 且主品 `position > 0` → 状态「副品断货·主品有货」，不计入断货、不出补货建议、小计首断忽略；主副关系保留在明细，不合并原始数据；
- 快照生成时对 `hookCount` 已知的同组 SKU 写 `substituteMain`；页面运行期也会按 `fam + pack + color` 推导。

### 3.9 交叉验证与预警

1. **仓×SKU**：库存接口 `transit` 与入库单待到货合计比较，`|diff| / max(...) ≤ tolerancePct%` → 容差内，`=0` 一致，否则超容差；
2. **柜级**：入库单件数（同柜所有入库单合计）vs 采购已确认套数；`purchase=0` → 仅入库单；在容差内 → 容差内；入库多于采购 → 采购证据不足；入库少于采购 → 入库少于采购；
3. **到港/到仓冲突**：`|vesselEta - expectedDate| ≥ 3 天` → 冲突；
4. **缺失柜**：采购有柜号但本期入库单无该柜号 → 列 `issues[]`（`PURCHASE_WITHOUT_INBOUND`，不计入在途）；ETA 冲突列 `ETA_CONFLICT`；
5. 质量清单 `quality[]` 展示截断、缺箱规、未接入口径等；容差内只记录不提示。

---

## 4. 截面生成（`build_restock_snapshot.py`）

把 `dataset.json` 转成 pangu-restock 的 `Snapshot`（契约见 `openapi.json` / `schemas/snapshot.schema.json`）：

| 截面字段 | 来源 |
|---|---|
| `date` / `meta.cutoffDate` | 配置 `snapshot.date`（默认 `today`）/ 配置 `snapshot.cutoff`（缺省为 `date` 之前最近周六） |
| `meta.sources` | `dataset.meta.sources`，按 `snapshot.source_codes` 顺序赋 code；`fetchedAt` 补时区 ISO 8601；`oms.outbound` 的 fetchedAt 取 dataset 构建日期 |
| `config.categories` | `snapshot.category_order` × `category_ids` |
| `config.warehouses` / `groups` | `dataset.inventory/inbound` 中的仓 + `warehouses` 映射；组内 `leadTime`、`ports`、`stopShip`（`stop_ship_groups`） |
| `config.transferPolicy` | `snapshot.transfer_policy` |
| `config.params` | `dataset.defaults` 中的核心参数 |
| `config.attributes` | pack/hook/size 正则、colorDict（`snapshot.color_en`）、categoryRules、substituteRule |
| `skus[]` | SKU 主数据 + categoryId + `hookCount`（从 hookText 解析）+ `boxSpecId`；`fam` 为附加保留字段 |
| `stock[]` | `dataset.inventory` → `available/locked/transit`，`operateTime` ISO 化 |
| `inboundOrders[]` | `dataset.inbound` + 五档推导 + `portEta/portEtaRaw/etd/vesselEta/vesselSrc/statusName/created` 等保留字段；`lines[].qty` 必须 >0 |
| `outboundDaily[]` | `dataset.outbound` 展平成 `{date,group,sku,qty}`，唯一键 `(date,group,sku)` |
| `outboundPlatformDaily[]` | 由原始出库明细按相同去重/归日规则重建 `平台×仓组×日`；完成后与 `dataset.outboundPlatform` 聚合值核对，不一致则停止生成 |
| `vessels[]` / `purchases[]` | `dataset.vessels` / `dataset.purchases`（空串转 null） |
| `boxSpecs[]` | 采购箱规 JSON：`innerCm` 拆三边，`innerVolumeM3`，`perInnerBox=1`，`container70M3InnerBoxes` 保留 |
| `issues[]` | ETA 冲突（`|expected - vesselEta| ≥ 3 天`）与采购有柜无入库单（`PURCHASE_WITHOUT_INBOUND`） |
| `quality[]` | `dataset.quality` 的中文级别映射为 `high/medium/low` |
| 附加字段 | `summary`、`leadTimeOrder` 等原样保留，供页面适配；schema 允许附加字段 |

**自检**：SKU/仓库/箱规/主副品引用完整、库存非负、入库单 `qty = Σ lines.qty`、出库日期不晚于截面日、出库/平台日唯一键不重复、待收货合计可配置断言（`expect_pending_qty`）。

**上传**：`ops/snapshots.py validate snapshot.json` → `ops/snapshots.py put snapshot.json`；同日修订须 `--if-match 当前截面 id`（缺失先 `status --date` 查询）。回执核对 date、计数与服务端规范化 sha256。

---

## 5. 本地 / 线上数据流

```
OMS API ──lx_fetch.py──▶ raw JSON/JSONL
                          │
海运柜期 / 采购发运 / 箱规 ──▶ build_dataset.py ──▶ dataset.json（+ 本地 data.js）
                                                   │
                                                   ▼
                                      build_restock_snapshot.py ──▶ snapshot.json
                                                   │
                              POST /api/v1/snapshots/validate + PUT /api/v1/snapshots/{date}
                                                   │
                                                   ▼
                         PostgreSQL pangu_restock ──▶ GET /restock/api/state ──▶ web/assets/boot.js
                                                   │
                                      web/assets/engine.js + app.js（7 个页面）

本地双击 index.html：boot.js 读 assets/data.js
线上 /restock/：boot.js 读 api/state，适配为本地数据结构；「更新数据」按钮重新拉取最新 state
```

- 业务数据、原始 JSON/JSONL、真实配置文件、密钥均不得进入 GitHub；仓库只保存脚本、脱敏示例配置、文档和合成示例。
- 页面代码由本地私有工作区同步到 `web/`（见私有同步脚本）；数据由 REST API 单独上传。
