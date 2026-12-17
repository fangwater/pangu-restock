# pipeline — 备货数据流水线与计算规则

`备货系统` 现有的取数、数据集构建、截面上传和页面计算规则整理在这里。  
**仓库只放代码、脱敏配置示例和文档**；真实配置、OMS 凭证、原始数据、`dataset.json`、快照、`data.js` 一律留在私有工作区，不进 Git。

线上自动更新的运行方式见 [服务端同步](server.md)。以下文件流程仅用于独立工作区。

## 目录

```
pipeline/
  README.md                  本文件：流程、依赖、运行方式
  rules.md                   数据转换与计算规则（字段映射、时区、五档、公式、拼柜、核对、截面）
  requirements.txt           Python 依赖说明
  config.example.json        脱敏配置示例（占位仓库/类目/账号）
  lx_fetch.py                领星 OMS 取数（只读；凭证仅环境变量）
  build_dataset.py           raw JSON/JSONL + 海运柜期/采购发运/箱规 → dataset.json
  build_restock_snapshot.py  dataset.json → pangu-restock 截面 JSON（本地自检）
```

页面运行期计算在 `web/assets/engine.js`，字段契约在 `docs/04-snapshot-json.md`，接口在 `docs/05-rest-api.md` / `openapi.json`。

## 依赖

- Python ≥ 3.9（仅标准库；`zoneinfo` 需系统时区数据）
- `lx_fetch.py` 通过 Python 标准库发起 HTTPS 请求。
- 上传截面/附件：`cryptography`（仅 `ops/snapshots.py` 需要，见 `requirements.txt`）
- 可选：`node` + `jsdom` 仅用于本地页面/适配器测试

## 配置（私有，不入库）

1. 复制 `config.example.json` 到自己的私有目录（例如工作区 `config/pipeline.json`）；
2. 按实际业务填写 `warehouses`（仓代码→仓组、时区）、`groups`、`lead_time`、`defaults`、`sku_rules`（SKU 正则/类目/颜色/挂钩/箱规映射）、`inbound_rules`、`inputs`、`outputs`、`snapshot` 等；
3. `base_dir` 是相对配置文件所在目录的根目录，`inputs/outputs` 里的路径相对它解析；
4. 三个脚本默认读取 `<脚本上级目录>/config/pipeline.json`，也可用 `--config FILE` 或环境变量 `PANGU_PIPELINE_CONFIG` 指定。

示例配置里的仓代码 `WH-*`、类目「衣架甲/乙」、账号「主体A/B」都是占位值，仅说明结构，不代表真实业务数据。

## 运行顺序

### 1. 取数（`lx_fetch.py`）

凭证只通过环境变量传入（变量名在配置 `fetch.accounts[].key_env / secret_env` 指定）：

```sh
export LX_KEY_A=...  LX_SECRET_A=...
export LX_KEY_B=...  LX_SECRET_B=...

python3 pipeline/lx_fetch.py inventory --config /private/pipeline.json
python3 pipeline/lx_fetch.py inbound   --config /private/pipeline.json            # 默认 inbound_account
python3 pipeline/lx_fetch.py outbound  --account 主体A --start "2026-11-01 00:00:00" \
        --end "2026-12-01 00:00:00" --suffix _1201 --config /private/pipeline.json
python3 pipeline/lx_fetch.py outbound  --account 主体B --start "2026-09-01 00:00:00" \
        --config /private/pipeline.json
```

- 输出目录取配置 `fetch.data_dir`（或 `--data-dir`）：`inventory.json`、`inbound.json`、`outbound_list_*.json`、`outbound_detail_*.jsonl`（文件名由账号配置 `outbound_list_file / outbound_detail_prefix` 决定）；
- `--suffix` 用于补抓标记，如 `outbound_detail_a_1201.jsonl`；把补抓文件路径加入配置 `inputs.outbound_details` 即可合并；
- 入库单 `--account` 不能混主体：不同主体的入库单接口不要合并到同一份 `inbound.json`。

### 2. 构建数据集（`build_dataset.py`）

准备配置 `inputs` 中的其他输入：

- 海运柜期 JS：`window.<vessels_global> = {"meta": {...}, "shipments": [...], "pending": [...]}`；
- 采购发运 JSON：`{"asOf": "...", "entries": [{"containerId","contractId","category","pack","quantitySalesPacks","supplier","shipmentQuantityStatus"}]}`；
- 采购箱规 JSON：`[{"id","name","innerCm":"L*W*H","innerVolumeM3","container70M3InnerBoxes"}]`。

```sh
python3 pipeline/build_dataset.py --config /private/pipeline.json
# 可选：--dataset OUT.json  --data-js OUT.js（--data-js - 表示不写 data.js）
```

输出 `outputs.dataset`（`dataset.json`）与 `outputs.data_js`（本地离线 `data.js`；线上不使用）。  
转换口径（去重、时区归日、SKU 解析、箱规匹配、质量清单等）见 `rules.md` 第 1–2 节。

### 3. 生成并上传截面（`build_restock_snapshot.py` + `ops/snapshots.py`）

```sh
python3 pipeline/build_restock_snapshot.py --config /private/pipeline.json
# 可选：--dataset/--boxspec/--output 覆盖配置路径；输出为 snapshot.json
```

自检通过后上传（需要已登记的 Ed25519 私钥；候选/生产环境按 `README.md` 的说明）：

```sh
python3 ops/snapshots.py status
python3 ops/snapshots.py validate /private/restock_snapshot.json
python3 ops/snapshots.py put /private/restock_snapshot.json
# 同日修订：先查当前 id，再 --if-match <id>
```

截至当前数据量级参考：54 SKU / 183 库存行 / 79 入库单（23 待到货）/ 4,341 出库日行 / 938 平台日行 / 36 柜 / 163 条采购发运 / 20 箱规。

## 数据与页面计算的关系

- `build_dataset.py`、`build_restock_snapshot.py` 只做 **数据获取、清洗、映射、校验与截面生成**；
- 需求日均、完整周趋势、断货还原、在途五档、头寸/覆盖天数、断货推演、补货建议、承接权重、拼柜、主副 SKU、交叉核对等 **运行期计算** 由 `web/assets/engine.js` 读取截面数据完成；
- 两边的规则必须保持一致：规则整理见 `rules.md`，字段级公式见 `docs/03-data-formulas.md`，页面通过 `web/assets/boot.js` 把截面适配为本地页面数据结构。
