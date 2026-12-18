# 03 数据来源与计算公式

## 1. 数据来源与字段映射

| 来源 | 拉取接口/文件 | 快照字段 | 关键字段 |
|---|---|---|---|
| OMS 库存 | `integratedInventory/pageOpen`（永立、永储两个账号分别调用） | `stock[]` | `warehouseCode`、`sku`、`subject`、`available`、`locked`、`transit` |
| OMS 入库单 | `inboundOrder/pageList` + `detail` | `inboundOrders[]` | `inboundNo`、`warehouseCode`、`status`、`expectedDate`、`receivedAt`、`shelvedAt`、`containerNo`、`portEta`、`lines[].qty` |
| OMS 出库单 | `outboundOrder/pageList` + `detail`（status=3 已出库） | `outboundDaily[]`、`outboundPlatformDaily[]` | 出库时间、仓、SKU、数量、平台编码 |
| 海运模块 DS | 柜票数据集（柜号、ETD、ETA、目的港） | `vessels[]` | `containerNo`、`etd`、`eta`、`pod` |
| 采购模块 | 发运证据（柜 × 规格 × 已确认套数） | `purchases[]` | `containerNo`、`pack`、`qty`、`category` |
| 采购箱规 | 规格尺寸表（20 个规格：内箱尺寸、体积） | `boxSpecs[]` | `innerVolumeM3`、`perInnerBox` |
| 平台字典 | 运营配置 | `config.platforms[]` | `code`、`name` |

口径：库存去重按 `(subject, warehouseCode, sku)` 取最新 `operateTime` 快照；入库单按单号去重；出库按单号去重后按 `outboundTime` 归日；四种主体字段与未知值原样保留。

## 2. 时间口径

**全部按仓所在时区归日**（`config.warehouses[].timezone`），不是北京时间。

以出库来源的抓取时间（缺失时用生成时间）换算各仓本地日期，取最早日期的前一日为全部仓已结束日，上限为截面日期前一日。分仓比例截至该日。基线和趋势截至该日或更早的最近周六，以完整周减小周内发货节奏的影响。逐日推演从截面日期开始。

## 3. 全美需求速率

先按 SKU 汇总所有仓的实际出库，包含后来停发的仓。单仓缺货时，其他仓承接的单量仍属全美需求。全美都无法履约期间的潜在订单不能从出库量直接观测。

```
F(d)       = 月系数(categoryId, month) × 时段系数(categoryId, d)
avg(I)     = Σ 全美出库(d ∈ I) / Σ F(d ∈ I)
base       = avg(截至周六的 demandWindow 个完整日)
trend      = clamp(avg(最近 n 日) / avg(前 n 日), 1 − cap, 1 + cap)
forecast(d)= base × trend × F(d)
forecast_g(d) = forecast(d) × w[g]
```

- 默认基线 30 天，n 为 trendWindow（默认 7 天），cap 默认 30%。基线低于 minDailyForTrend、上一窗口无销量，或截至周六从齐货日起不足 max(demandWindow, 2n) 天时，趋势取 1。手工全仓基线优先，趋势取 1，仍按日期调整。
- 月系数取截面 config.seasonFactors，时段系数取运营设置，缺省均为 1。起止日均含，结束后恢复月系数，连续多个时段可以表示分阶段恢复。类目时段覆盖全类目时段，同一范围时段禁止交叉。历史窗口按系数合计还原基线，避免重复折减。历史出库图始终使用实数。
- 试算曲线比较同一组齐货条件下，无时段系数与应用全部时段后的逐日需求。备货量按各 SKU 实际提前期、覆盖期和安全垫计算，遵循备货建议页的主副品排除规则。可售天数仍是按当日速率折算的静态值。
- 美国节假日由 `ops/holiday_calendar.py` 调用 Prophet 的 make_holidays_df 离线生成，日历覆盖 2026–2031 年。日历仅提供日期和名称，影响期与幅度由运营维护，未拟合节日效应。

### 预测设置

浏览器 `GET /api/state` 返回独立于 dataset 的 forecast 对象。starts 记录每个类目的 categoryId 和齐货起始日 start，periods 包含 categoryId（空串表示全部）、name、start、end、factor（0.01–10）。试算仅在页面内存生效。管理员使用同源 `POST /api/forecast` 提交完整 forecast 和当前 version，带 `X-Restock-Request: 1`。过期版本返回 409，非法区间返回 422。刷新截面不改动设置，设置也不改变机器接口的原始截面或哈希。

**断货还原**（全仓口径，作用于 `base` 与 `trend`）：

触发：全仓可售 = 0，存在最后出库日 `lastSale`，且 `date − lastSale ≥ soldOutValidDays(3)`。

```
anchorStart = lastSale − (anchorWindow − 1)              # anchorWindow = 7
anchor      = avg([anchorStart, lastSale])
base = anchor; trend = 1; forecast(d) = anchor × F(d)
restored = { from: lastSale, days: date − lastSale, anchorStart, anchor, prevBase }
```

原始出库数据始终保留；还原值单独字段展示，两者不互相覆盖。无出库记录的 SKU（近 90 天）为「待核」；近 60 天无出库的 SKU 在销量表隐藏并计数。

## 4. 在途五档与头寸

入库单 `status`：`1` 待到货、`4` 已收货已上架、`5` 已取消。五档由入库单字段推导（生成端计算并写入 `transitState`，前端只读）：

| 档位 | 判定（按顺序） | 处理 |
|---|---|---|
| 已取消 | `status = 5` | 剔除，不计入 |
| 已上架 | `status = 4` | 并入现货，不计在途 |
| 已到港未收货 | `status = 1` 且 `portEta ≤ date` | 计入头寸；到仓日 = `portEta` + 到港到提柜 + 提柜到上架 |
| 在途 | `status = 1` 且 `etd ≤ date` | 计入头寸 |
| 已定船待装柜 | `status = 1` 且其余情形（有柜号/船名或 ETA） | 计入头寸，置信度低/中 |
| 待定船 | 采购侧存在该柜但无入库单 | 只作计划展示，**不计入** 头寸 |

到仓日 `arriveDate`：优先 `inboundOrders[].expectedDate`；否则 `vessel.eta` + `port2pick` + `pick2shelf`；缺失则空。

```
available(sku, group) = max(0, Σ stock.available − Σ stock.locked)      # 该组
inTransit(sku, group) = Σ lines.qty, 条件: inbound.group=group, status=1,
                        transitState ∈ {已到港未收货, 在途, 已定船待装柜}
position = available + inTransit
```

置信度 `confidence`：已上架/已到港高或中；已定船、无 ETA 低；由生成端给出，前端展示。

## 5. 覆盖天数、断货推演与售完日

```
coverDays  = available / forecast          # 可售天数
coverAll   = position / forecast           # 含在途天数
```

时间轴：从 `date` 起逐日模拟至 `max(projectionDays, 730)`（`projectionDays` 默认 120），产出展示序列截至 `projectionDays`。

```
qty = available
for i = 0..730:
    qty += arrivals(date + i)              # arriveDate 等于该日的入库单数量
    qty -= forecast(date + i)              # 在途仅在预计到仓当日加一次
    if qty < 0: gap += -qty; qty = 0
    if forecast(date + i) > 0 and qty <= 0:
        记录断货日；合并连续日期为断货窗口 {start, end, days}
```

输出：`firstStockout`（首个断货日）、`windows[]`、`stockOutDays`、`gap`（缺口件数）、`beyond`（首断超出展示窗口）。窗口内无断货时，把 730 天模拟到的首断日作为「预计售完日」输出；730 天内不断货则为空。

## 6. 建议量、发运日与分仓分配

提前期四段：`L(group) = prep + sea + port2pick + pick2shelf`（`config.groups[].leadTime`，天）。

**承接权重**（按 SKU）：

```
from = max(全部仓已结束日 − demandWindow + 1, 类目齐货起始日)
raw[g] = [from, 全部仓已结束日] 各仓实际出库量
       # 齐货期不足 demandWindow 或 SKU 无出库时用同期间的类目合计
w[g] = raw[g] / Σ raw
       # 类目也无出库时按承接配置归一分配，无承接配置时在发仓均分

对 config.transferPolicy.stoppedGroups 中每个停发仓 s：
    moved = w[s]; w[s] = 0
    按 transferPolicy.targets[].ratio 把 moved 分到承接仓
```

**加权提前期与建议**：

```
Lw        = Σ w[g] × L(g)
target    = Σ forecast(d)                         # 从截面日起 Lw + coverage + pad 天，末日按比例
gapBefore = 首次预计到仓前逐日未满足的需求合计
suggestRaw= max(0, target − position, gapBefore)
suggest   = ceilTo(suggestRaw, pack)              # 按销售包装装数向上取整
latestShip= firstStockout − (round(Lw) + shipBuffer)   # shipBuffer=3
arriveBy  = latestShip + round(Lw)
```

紧急度：`firstStockout ≤ date` → 已进入断货窗口；`latestShip < date` → 发运日已过；`firstStockout − date ≤ 30` → 30 天内断货；其余 → 正常；无断货 → 窗口内不断。清仓/停售不出建议，`suggest = null`。

**分仓分配** 按 suggest × w[g] 下取整，剩余套数按小数余量降序逐一分配。分仓详情与拼柜共用同一分配结果，分仓合计等于全美建议量。

## 7. 拼柜

按目的仓（承接仓）聚合：

```
volume(g)     = Σ suggest_g(sku) × innerVolumeM3(sku)
containers(g) = max(1, ceil(volume(g) / 70))
fillRate(g)   = volume(g) / (containers(g) × 70)
```

`perInnerBox` 为每内箱销售包装数（当前箱规表口径为 1 内箱 = 1 销售包装）；`innerVolumeM3` 缺失的 SKU 不计体积、组内标记「待箱规」。拼柜结果只是建议，不锁定采购执行。

## 8. 主副 SKU 替代

配置化规则（`config.attributes.substituteRule`，默认）：

```
同 categoryId + pack + color 的 SKU 组内：
    hookCount 最大者为 主品
    hookCount 较小者 substituteMain = 主品 sku
```

副品判定：`position = 0` 或 `coverDays < 3`，且 `main.position > 0` → 状态「副品断货·主品有货」；不计入已断货 SKU、不出补货建议、小计首断忽略该行。原值不合并，主副关系保留在明细。

## 9. 交叉验证与质量清单

```
1) 仓×SKU：接口在途(transit) vs 入库单待到货合计(inboundPending)
   rate = |transit − inboundPending| / max(transit, inboundPending)
   rate=0 → 一致；0<rate≤tolerancePct/100(5%) → 容差内；否则 → 超容差
2) 柜级：入库单件数 vs 采购套数
   |diff|/purchase ≤ 5% → 容差内；purchase<inbound → 采购证据不足；
   purchase>inbound → 入库少于采购；无 purchase → 仅入库单
3) 到港/到仓冲突：|vessel.eta − expectedDate| ≥ 3 天 → 冲突提示
4) 缺失柜：采购侧有柜号，本期入库单无该柜号 → 缺失预警（不计入在途）
```

容差内只记录不提示；缺失、冲突、超容差进入 `audit` 展示。质量清单 `quality[]` 由生成端给出（截断、重复、未匹配、箱规缺失、未接入主体等）。

## 10. 参数与配置（全部随截面下发）

| 参数 | 默认 | 说明 |
|---|---|---|
| `demandWindow` | 30 | 基线完整日窗口 |
| `trendWindow` | 7 | 完整周长度（固定 7） |
| `trendCapPct` | 30 | 趋势封顶 ±% |
| `minDailyForTrend` | 1 | 日均低于该值不放大 |
| `anchorWindow` | 7 | 断货锚值窗口（有效日） |
| `soldOutValidDays` | 3 | 连续无出库 ≥ 该值认定断货 |
| `coverage` | 30 | 覆盖期（天） |
| `pad` | 15 | 安全垫（天），与覆盖期合计 45 |
| `shipBuffer` | 3 | 发运缓冲（天） |
| `containerVolume` | 70 | 整柜可用容积（m³，理论校验） |
| `tolerancePct` | 5 | 数量差异容差（%） |
| `projectionDays` | 120 | 展示窗口（天），模拟固定到 730 |
| `freeRent` | 60 | 免租期（天，提示用） |
| `newProductDays` | 60 | 新品保护期 |
| `transferPolicy.stoppedGroups` | 配置 | 停发仓列表 |
| `transferPolicy.targets[]` | 6 : 4 | 转嫁承接仓及比例 |

类目、属性解析规则（装数、颜色、挂钩、尺寸/容量）、平台字典、生命周期默认值均在 `config` 中，不使用代码常量。

## 11. 复算示例（合成数据）

`date=2026-12-16`，`cutoffDate=2026-12-12`；`week1=12/06–12/12`，`week2=11/29–12/05`。
SKU `DEMO-001` 全仓：`baseWindow` 出库 300 套 → `base=10`；week1 出库 105 → `last7avg=15`；week2 出库 84 → `prev7avg=12`；`trend=min(1.3, 15/12)=1.25`（未封顶）；`forecast=12.5`。
`available=100`，`inTransit=200`，`position=300`。
示例提前期（合成）：美东 45、休斯顿 42、亚特兰大 46（停发）；权重：美东 0.6、休斯顿 0.4（亚特兰大原份额按 6:4 转嫁）。
`Lw = 0.6×45 + 0.4×42 = 43.8 → round 44`。
`target = 12.5 × (43.8 + 45) = 1110`；`suggestRaw = max(0, 1110 − 300) = 810`；`pack = 50` → `suggest = 850`。
`suggest_g`：美东 510，休斯顿 340。
`volume = 850 × 0.018 = 15.3 m³` → `containers = 1`，`fillRate = 21.9%`。
> 全部数字为脱敏合成示例；实际参数以截面 `config` 为准。
