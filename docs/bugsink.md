# 崩溃收集（Bugsink）

本机崩溃收集后端（Sentry 协议）。**由 dev 管理生命周期**（2026-12-15 · #101 从 diy2 的受管服务搬来）：
dev 启动即拉起、意外退出自愈，和 Jaeger（`docs/traces.md`）、VictoriaMetrics（`docs/metrics.md`）同一层。

- 面板：http://127.0.0.1:8765/ （admin / `diy2-bugsink`，项目 `diy-app`）
- 安装目录：`~/.diy2/monitor/bugsink/`（`venv/` + `app/`：`bugsink_conf.py` + `db.sqlite3`，**别删**）
- 运行状态：`build/bugsink/`（`bugsink.pid` / `bugsink.log` / `status.json` / `supervisor.json`，.gitignore 收）
- 谁在用它：diy2 前端 RUM 与未捕获异常（`apps/diy2/src/lib/monitor.ts`）。
  diy2 里还留着一份 `~/.diy2/services/bugsink/service.json`，但 **`autoStart: false`** ——
  只为「服务在跑时把 DSN 注入前端」那条读法（`runningServiceDsn`）；diy2 不再拉起/巡检它。

## CLI

```
./sha.sh bugsink status [--json]   # running / pid / 地址 / 自愈状态
./sha.sh bugsink start             # 启动（人工按停过也能拉起）
./sha.sh bugsink stop              # 停止（之后自动拉起不会违背）
./sha.sh bugsink open              # 打开面板
./sha.sh bugsink url               # 只打印面板地址
```

`--json` 输出稳定 JSON，给 agent 用。

## 自愈

意外退出 → 指数退避重起（1s → 2s → … 上限 60s）；连续失败 5 次停手等人工（`./sha.sh bugsink start`）。
人工 `stop` 记进 `supervisor.json` 的 `intent=stopped`，dev 自动拉起不会违背它。
稳定运行 60s 后重启计数归零。

## venv 解释器断了（2026-12-15 实测事故）

现象：启动报 `spawn .../venv/bin/bugsink-manage ENOENT`，每 5s 崩一次。
根因：venv 的 `bin/python3` 是**绝对路径软链**（建时指向 mise 的 python），那个解释器被换/删后悬空。
`BugsinkManager.ensureInstall()` 在启动前体检：发现 shebang 里的解释器不在 → 删掉断掉的
`python*` 软链，用本机 `python3` 在**同一目录**重跑 `python3 -m venv <venv>`（补回解释器链接与
`pyvenv.cfg`，`lib/python3.x/site-packages` 原样保留）。要用别的解释器就设 `DIY_BUGSINK_PYTHON`。

## 重建（换机器 / 数据丢了）

```bash
BASE=~/.diy2/monitor/bugsink
python3 -m venv $BASE/venv
$BASE/venv/bin/pip install "bugsink==2.7.3"
mkdir -p $BASE/app && cd $BASE/app && $BASE/venv/bin/bugsink-create-conf --template=local > bugsink_conf.py
DJANGO_SETTINGS_MODULE=bugsink_conf $BASE/venv/bin/bugsink-manage migrate
DJANGO_SETTINGS_MODULE=bugsink_conf $BASE/venv/bin/bugsink-manage createsuperuser
# 然后在 $BASE/app 里建项目（id=1），把 sentry_key 填进 ~/.diy2/services/bugsink/service.json 的 dsn
```

判定「上报是不是真的通」不要看页面有没有报错，看两处：diy2 `/api/info` 的 `monitor.dsn` 有没有值，
以及 `sqlite3 ~/.diy2/monitor/bugsink/app/db.sqlite3 "select count(*) from events_event;"` 有没有涨。
