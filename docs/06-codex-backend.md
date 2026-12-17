# 06 后端与部署

## 生产环境

- us_dev 的 `https://198.84.104.201/restock/` 由 Nginx 使用现有 HTTPS 证书代理到 `127.0.0.1:18132`。浏览器页面与 `api/state` 由[账户中心](https://198.84.104.201/accounts/)授权，支持只读和本页试算。试算不修改截面，管理员还需通过 RESTOCK_ADMINS 校验。代理配置依赖站点的认证子请求和 Bearer 令牌映射。Nginx 覆盖客户端身份头。健康检查和 OpenAPI 可公开读取。
- `api/v1` 通过 Ed25519 Bearer JWT 交付，签发者为 workbuddy 或使用独立公钥的 hk-restock（见[服务端同步](../pipeline/server.md)），受众为 `pangu-restock:snapshots`，有效期最长 120 秒。服务端只登记公钥。附件内容不提供下载。限制为单份截面或单附件 50 MiB，代理额外允许 1 MiB 表单开销。
- PostgreSQL 独立库 `pangu_restock`，本机角色 `pangu-restock` 使用 peer 认证。应用的 `DATABASE_URL`、`RESTOCK_UPLOADS` 由服务单元指定，`RESTOCK_ADMINS` 和 `RESTOCK_WORKBUDDY_PUBLIC_KEY` 由仅 root 可读的 `/etc/pangu-restock/access.env` 提供。
- 每次成功变更生成不可变的截面行，历史数据保留。当前指针和版本在同一事务内更新。版本按日期从 1 起算，按日期查询返回当日最后一版。历史列表包括同日修订，默认 30 条，范围 1 到 100。附件按业务对象、文件名去重，首次提交的截面关联保留。
- 服务使用仓库 JSON Schema 及跨集合引用校验。规范化先按时间合并重复库存行，再使用 Go encoding/json 按键排序、保留数组顺序和 json.Number 精度，取 SHA-256。以服务端回执为准。业务记录、令牌及附件正文不写入应用日志。

## 发布与监控

服务机预置 Go 1.26、PostgreSQL、Git、rsync、Nginx。管理员将 ops 下的服务单元安装至 `/etc/systemd/system`，将 deploy-after-sync.conf 安装为同步服务 drop-in，将 sync-main、deploy、backup 安装至 `/usr/local/libexec/pangu-restock`，并在 HTTPS 站点包含 nginx-restock.conf。系统配置不随 Git 提交自动替换。

同步定时器每两分钟检查 GitHub main。restock-git 拉取源码，restock-build 独立构建。健康检查核对提交号，失败时切换回上次可用版本。页面入口为 web/index.html，前端 JS、CSS、图表库等放入 web/assets/，由 Go 嵌入同一版本发布。页面不得注入业务数据或加载外部脚本。

```sh
systemctl status pangu-restock.service pangu-restock-sync.timer pangu-restock-backup.timer
journalctl -u pangu-restock-sync -u pangu-restock-deploy -u pangu-restock-backup -n 30
curl -fsS https://198.84.104.201/restock/api/health
```

## 备份

每五分钟在 VPS 本机检查一次。先用 pg_dump 获取一致的数据库快照，再复制按 SHA-256 命名的不可变原件。备份目录为 `/var/backups/pangu-restock/snapshots`，新增变化时保留最近 30 天且至少两份已有版本。未变化的原件以硬链接复用。运行配置与密钥不在备份内。此定时器无外部云端副本。

```sh
cd /var/backups/pangu-restock
cat local-checked
cd latest
sha256sum --quiet -c SHA256SUMS
pg_restore --list pangu_restock.dump
```

恢复演练先在隔离测试库中使用 pg_restore，检查表、当前截面及摘要，并根据 restock_files.sha256 对照 uploads/ 中的文件。禁止直接覆盖生产库。

## 测试

```sh
go test ./...
go vet ./...
RESTOCK_TEST_DATABASE='postgresql:///pangu_restock_test_local?host=/var/run/postgresql' RESTOCK_TEST_PYTHON=/usr/bin/python3 go test -count=1 -v ./...
node tests/browser.cjs
```

完整集成测试要求测试库名以 `pangu_restock_test_` 开头，Python 环境需安装 cryptography。tests/client.py 由 Go 测试在临时目录启动，使用本机 HTTPS、临时密钥、临时表与合成样例。正式提交客户端为 ops/snapshots.py。浏览器测试需 playwright-core 与 Chromium，可通过 CHROMIUM_PATH 指定可执行文件。测试不访问生产接口。
