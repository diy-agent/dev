#!/usr/bin/env bash
#
# _diy 开发辅助仓入口（TypeScript / npm workspaces）
#
# ── 编写规则 ────────────────────────────────────
# 1. 定义函数即为子命令：`foo() { ... }` → `./sha.sh foo`
# 2. 用 `run` 执行外部命令（带彩色日志）
# 3. 文件末尾保留 `sha "$@"` 调度入口
#
# ── 执行链 ──────────────────────────────────────
# sha.sh → source ./sha.common.sh → source vendor/sha/sha.bash
#
# 依赖主仓（../diy）的包走 path 依赖；主仓改了先 `cd ../diy && ./sha.sh build-pkgs`。
#

# shellcheck disable=SC2329,SC2317,SC2034
set -o errtrace -o errexit -o functrace -o pipefail
shopt -s globstar extglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "./sha.common.sh"

####################################################################################
# 子模块
####################################################################################

#: 子模块同步：把 vendor/（sha 脚本框架等）对齐到仓库记录的提交
#: 用法: ./sha.sh submodule update [--remote]
#: 缺省只对到「当前记录」的提交；--remote 跟到该 submodule 的上游分支最新。
sha.def "submodule.update" --opt "--remote:bool:跟到上游分支最新" --desc "更新子模块"
submodule.update() {
  local remote
  sha.parse "$@" || return $?
  case "${remote:-}" in
    1 | true | yes) set -- remote ;;
    *) set -- ;;
  esac
  if [ "${1:-}" = "remote" ]; then
    run git submodule update --init --recursive --remote
  else
    run git submodule update --init --recursive
  fi
  run git submodule status
}

####################################################################################
# 必备子命令
####################################################################################

# 每个 workspace（pkgs/* + apps/*）都是一个独立单元：自己带 sha.sh 与 tsconfig
_workspaces() {
  local d
  for d in pkgs/* apps/*; do
    [ -f "$d/package.json" ] || continue
    echo "$d"
  done
}

#: 删本仓各包的产物与依赖缓存
clean() {
  run rm -rf ./build ./dist
  local d
  while read -r d; do ( cd "$d" && ./sha.sh clean ); done < <(_workspaces)
}

#: 同步依赖（npm install）
sync() {
  run npm install
  run git submodule update --init --recursive
}

# 在每个 workspace 里跑一条命令（如 `./sha.sh exec npx tsc -p tsconfig.json`）
# 注意：这里覆盖了 bash 内建 `exec` 的名字；本脚本与其 vendor 均不调用内建 exec。
#: 在各 workspace 里并行执行同一个子命令
exec() {
  local d
  while read -r d; do
    echo "${info}▸ $d${reset}"
    ( cd "$d" && "$@" ) || return 1
  done < <(_workspaces)
}

#: 全仓类型检查 + lint
check() {
  local d
  while read -r d; do
    echo "${info}▸ $d${reset}"
    ( cd "$d" && ./sha.sh check ) || return 1
  done < <(_workspaces)
}

#: 自动修复（lint-fix + fmt-fix）
fix() {
  local d
  while read -r d; do ( cd "$d" && ./sha.sh fix ); done < <(_workspaces)
}

#: 跑全部单测
#:
#: **逐 workspace 跑**（与 `check` 同形状），不在根上跑一次：vitest 只读 **cwd 的** 配置，
#: 在根上跑会顶掉各包自己的 vitest.config.ts —— dev-ui 的 `environment: 'happy-dom'` 就没了，
#: 症状是 `@testing-library/user-event` 报 `Cannot read properties of undefined
#: (reading 'Symbol(Node prepared with document state workarounds)')`（document 不存在）。
#: 也没在根上放 vitest.config.ts：同样会顶掉子包配置，而且它还会顺手扫进
#: `build/lab/home/ref/` 那份 ref 镜像（第三方仓库自带 test，一轮 13 分钟）。
test() {
  local d
  while read -r d; do
    if [ -f "$d/vitest.config.ts" ]; then
      echo "${info}▸ $d${reset}"
      ( cd "$d" && npx vitest run "$@" ) || return 1
    fi
  done < <(_workspaces)
}

# dev-core / dev-page 先编 lib（apps/dev 的装配器按包名解析它们）
#: 构建本仓所有包
build() {
  ( cd pkgs/dev-ref && ./sha.sh build )
  ( cd pkgs/dev-chaos-core && ./sha.sh build )
  ( cd pkgs/dev-chaos-cli && ./sha.sh build )
  ( cd pkgs/dev-core && ./sha.sh build )
  ( cd pkgs/dev-page && ./sha.sh build )
}

# 源码方式跑 ref CLI（cwd 即作用域：请在想操作的目录下调用；##510 起入口只在开发期用）
#: 源码方式跑 dev-ref CLI（cwd 即作用域）
dev() {
  run npx tsx "$SCRIPT_DIR/pkgs/dev-ref/src/cli/index.ts" "$@"
}

#: 故障注入 / 录制 / 回放代理（模型网关换成可控的一跳；产品代码一行不改）
#: 用法: ./sha.sh chaos proxy|replay|ls [...]（-h 看全部）
chaos() {
  run npx tsx "$SCRIPT_DIR/pkgs/dev-chaos-cli/src/cli.ts" "$@"
}

#: 本机指标库 VictoriaMetrics（dev 启动自动拉起；CLI：status / targets / open / query / url）
metrics() {
  run npx tsx "$SCRIPT_DIR/scripts/metrics.mts" "$@"
}

#: 本机调用链库 Jaeger v2（dev 启动自动拉起；CLI：status / start / stop / open / url / otlp）
traces() {
  run npx tsx "$SCRIPT_DIR/scripts/traces.mts" "$@"
}

#: 本机崩溃收集 Bugsink（dev 启动自动拉起；CLI：status / start / stop / open / url）
bugsink() {
  run npx tsx "$SCRIPT_DIR/scripts/bugsink.mts" "$@"
}

# ── 全局 bin（##518 同主仓口径：npm link 到全局 PATH）────────────────────────
# 本仓只有 apps/dev 声明了 bin（`dev`）。link 后任意目录都能 `dev` 起启动器；
# 启动器起来会自己拉起 VictoriaMetrics，所以不需要额外记 metrics 的启动命令。

_link_global_bin() {
  local prefix
  prefix="$(npm prefix -g)"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) printf '%s\n' "$prefix" ;;
    *) printf '%s\n' "$prefix/bin" ;;
  esac
}

# 本仓各 workspace 声明的 bin 名（package.json.bin 的键；字符串形态取包名末段）
_ws_bin_names() {
  node -e '
    const fs = require("fs"), path = require("path");
    const out = [];
    for (const root of ["pkgs", "apps"]) {
      if (!fs.existsSync(root)) continue;
      for (const d of fs.readdirSync(root)) {
        const p = path.join(root, d, "package.json");
        if (!fs.existsSync(p)) continue;
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        if (!j.bin) continue;
        if (typeof j.bin === "string") out.push(String(j.name).split("/").pop());
        else out.push(...Object.keys(j.bin));
      }
    }
    console.log(out.join("\n"));
  '
}

#: 把各 workspace 的 bin link 到全局（本仓目前是 `dev`）
#: 用法: ./sha.sh link
link() {
  local bindir name d
  bindir="$(_link_global_bin)"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    rm -f "$bindir/$name" "$bindir/$name.cmd" "$bindir/$name.ps1"
  done < <(_ws_bin_names)
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    ( cd "$d" && run npm link ) || return 1
  done < <(_workspaces)
  local names
  names="$(_ws_bin_names | tr '\n' ' ')"
  echo "已 link 到 ${bindir}：${names}"
}

#: 解除全局 link
#: 用法: ./sha.sh unlink
unlink() {
  local d
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    ( cd "$d" && npm unlink -g >/dev/null 2>&1 ) || true
  done < <(_workspaces)
  echo "已解除本仓 workspace 的全局 link"
}

sha "$@"
