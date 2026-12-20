#!/usr/bin/env bash
#
# apps/dev — dev 启动器装配器（##508 从主仓 apps/dev 搬来并拆包）
#
# ── 编写规则 ────────────────────────────────────
# 定义函数即为子命令：`foo() { ... }` → `./sha.sh foo`
#
# ── 执行链 ──────────────────────────────────────
# sha.sh → source ../../sha.common.sh → source vendor/sha/sha.bash → ####################################################################################
# app —— 多实例管理（##518）：new / list / stop
#
# 为什么要有这一层：`run.lab` 在前台占着终端，而「再起一份做 A/B 测试」是日常需求。
# 这一层只管**后台起 / 列 / 停**。
#
# ##518 用户裁：**没有槽位**。多份实例 = 多个数据根 + 各自的名字，都由人显式给
# （`app new --home <新根> --name <名字>`）；缺省根的实例在跑就拒绝，不自动编号。
####################################################################################

_reg_dir() { echo "${DIY_DEV_HOME:-$HOME/.diy/dev}/apps"; }

# 本 worktree 的在跑实例：每行 `name<TAB>pid<TAB>home`（name 取实例自报，没名字就 pid）
_running() {
  local reg repo; reg="$(_reg_dir)"; repo="$(_repo_root)"
  [ -d "$reg" ] || return 0
  node -e '
    const { readdirSync, readFileSync } = require("node:fs");
    const [dir, repo] = process.argv.slice(1);
    const out = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      let rec;
      try { rec = JSON.parse(readFileSync(`${dir}/${name}`, "utf-8")); } catch { continue; }
      if (rec.app !== "diy-dev" || rec.worktree !== repo) continue;
      try { process.kill(rec.pid, 0); } catch { continue; } // 死记录不算
      out.push([String(rec.name ?? rec.launch ?? ""), String(rec.pid), String(rec.diyHome ?? "")]);
    }
    out.sort((a, b) => a[1].localeCompare(b[1]));
    for (const row of out) console.log(row.join("\t"));
  ' "$reg" "$repo"
}


#
# 产物按变体分根：build/<variant>/{main,preload,renderer}
# 数据根在**仓库根** build/<variant>/home（与主仓 pkgs.ts 各包同一约定）
#
# 依赖方向：本仓 → 主仓（../diy）。主仓改了先 `cd ../diy && ./sha.sh build-pkgs`。
#

# shellcheck disable=SC2329,SC2317,SC2034
set -o errtrace -o errexit -o functrace -o pipefail
shopt -s globstar extglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "../../sha.common.sh"
# 选项/位置参数解析（sha.parse / sha.def）在新版里单独成文件
if ! declare -F sha.parse >/dev/null; then source "$SCRIPT_DIR/../../vendor/sha/sha_opt.bash"; fi

# ── 产物 vs 变体：两件事，别绑一起 ─────────────────────────
# 产物（tsc + esbuild）只跟**源码**有关：一份，落在 `build/app/`，与变体无关。
# 变体只决定**运行空间**：数据根 `build/<variant>/home`、`DIY_ENV`、CDP / 副屏行为。
#   lab  = 试验（development、CDP、副屏、watch 重启会打断轮次）
#   prod = 生产（production、真数据根；改 src 不重启）
_build_dir() { echo "build/app"; }
# 数据根：`build/<variant>/home` —— 变体 = 哪类入口（lab / staging）。
#
# ##518 用户裁：**slot 取消**。一个变体一个缺省根；「再起一份」不再靠编号猜，
# 而是显式给 `--home <新根>`（数据根就是身份的一部分），实例名字自己报（--name）。
_home_dir() {
  local variant="${1:-lab}"
  echo "$(_repo_root)/build/$variant/home"
}
_repo_root() { ( cd "$SCRIPT_DIR/../.." && pwd ); }
_main_repo() { ( cd "$SCRIPT_DIR/../../../diy" && pwd ); }

clean() { run rm -rf ./build ./dist ./lib; }
#: 同步依赖（本包无依赖，空实现）
sync() { :; }
#: 类型 + lint
check() { typecheck; lint; }
fix() { fmt-fix; lint-fix; }
#: 跑测试（本包无单测，空实现）
test() { :; }
test-unit() { :; }

# electron 二进制就绪：复用主仓的 ensure-electron（全机 store + 本仓 node_modules 软链；
# npm workspaces 把 electron 提升到仓根，所以 ROOT 传仓根而不是 app 目录），
# 缺 dist 时 electron 会「惰性下载且无超时」把 lab 静默卡死（主仓 2026-10 实测）。
_ensure_electron() {
  # 已就绪就**什么都不跑**：`dev` 是日常启动命令，不该每次都 spawn 一个 node 去检查。
  # path.txt 是相对 electron 包根的路径；dist 下可执行文件在 = 真正能用。
  local root rel
  root="$(_repo_root)"
  if [[ -f "$root/node_modules/electron/path.txt" ]]; then
    rel="$(cat "$root/node_modules/electron/path.txt")"
    [[ -x "$root/node_modules/electron/dist/$rel" ]] && return 0
  fi
  run env DIY_ENSURE_ELECTRON_ROOT="$root" node "$(_main_repo)/scripts/ensure-electron.mjs" --quiet
}

# 本 app 的产物齐不齐（齐了就不再编：启动命令不该顺手跑 tsc / esbuild）
_has_app_build() {
  local d; d="$(_build_dir)"
  [[ -f "$d/main/index.mjs" && -f "$d/preload/index.cjs" && -f "$d/renderer/index.html" && -f "$d/renderer/index.js" ]]
}

# 依赖包先编 lib：主进程按包名 import、renderer 打包读 exports，都指向 lib/*.js
# 顺序 = 依赖顺序：dev-page → dev-core；dev-server 是 web 形态的服务端骨架（##531）
#
# 已去：主仓的 workbench / workbench-ui —— dev-page 不再依赖 electron 包（repoRootOf 已搬进 dev-core），
# workbench-ui 那套手写 DOM 布局早已不用（它与 diy2 的 AreaHost 是两套真源）。
_build_deps() {
  ( cd "$SCRIPT_DIR/../../pkgs/dev-ref" && ./sha.sh build )
  ( cd "$SCRIPT_DIR/../../pkgs/dev-agent" && ./sha.sh build )
  ( cd "$SCRIPT_DIR/../../pkgs/dev-core" && ./sha.sh build )
  ( cd "$SCRIPT_DIR/../../pkgs/dev-fs" && ./sha.sh build )
  ( cd "$SCRIPT_DIR/../../pkgs/dev-server" && ./sha.sh build )
  ( cd "$SCRIPT_DIR/../../pkgs/dev-page" && ./sha.sh build )
}

#: 构建全部产物（tsc + 依赖包 lib + main/preload/renderer）
#: 用法: ./sha.sh build
#: 产物固定 build/app，与变体无关。
build() {
  run npx tsc -p tsconfig.build.json
  _build_deps
  _build_main
  _build_preload
  _build_renderer
}

_build_main() {
  local d; d="$(_build_dir)"
  # @diy-agent/* 保持外部：运行时按包名解析（真插件边界）
  run npx esbuild main.ts --bundle --platform=node --format=esm --target=node22 \
    --external:electron "--external:@diy-agent/*" --outfile="$d/main/index.mjs"
}

_build_preload() {
  local d; d="$(_build_dir)"
  # sandbox 下的 preload 只能是 CJS；只外置 electron
  run npx esbuild preload.ts --bundle --platform=node --format=cjs --target=node22 \
    --external:electron --outfile="$d/preload/index.cjs"
}

# 界面：**React 19**（##518 试点转正）—— 样式走 tailwind v4 CLI（esbuild 不认 @theme），
# 脚本走 esbuild 的 automatic JSX。产物仍是 build/app/renderer/{index.js,index.css,index.html}。
_build_renderer() {
  local d; d="$(_build_dir)/renderer"
  run mkdir -p "$d"
  # 样式源在 UI 包里：直接给仓库内路径（apps/dev 没有自己的 node_modules，`./node_modules/...` 解析不到）
  run npx @tailwindcss/cli -i "$(_repo_root)/pkgs/dev-ui/src/index.css" -o "$d/index.css" --minify
  # `--alias:react` / `--alias:react-dom` 不能省（##531）：`@diy-agent/workbench-shell` 等
  # 是 file: 依赖，esbuild 按**真实路径**（主仓）解析它的 import，于是它的 `react` 解析到
  # 主仓那份 —— 一份界面里进了两个 React，第一个 hook 就炸
  # `Cannot read properties of null (reading 'useState')`。
  # 别名把它们钉到本仓这一份（子路径 `react/jsx-runtime` 也跟着走，jsx=automatic 要用）。
  # format=esm（不是 iife）：Perspective 的 d3fc 图表面板带 top-level await，iife 装不下；
  # 对应 index.html 里写 <script type="module">。
  run npx esbuild renderer.ts --bundle --platform=browser --format=esm --target=es2022 \
    --jsx=automatic --define:process.env.NODE_ENV='"production"' \
    "--alias:react=$(_repo_root)/node_modules/react" \
    "--alias:react-dom=$(_repo_root)/node_modules/react-dom" \
    --minify --outfile="$d/index.js"
  run cp index.html "$d/index.html"
  # Perspective 主题 + 图标 css：图表插件的 --d3fc-series 等颜色变量只在主题里（不拷就切不了图表插件）
  run cp "$(_repo_root)/node_modules/@finos/perspective-viewer/dist/css/pro-dark.css" "$d/perspective-theme.css"
  run cp "$(_repo_root)/node_modules/@finos/perspective-viewer/dist/css/icons.css" "$d/perspective-icons.css"
}

# web 形态的服务端（##531）：纯 node，不 import electron
#
# `@diy-agent/*` **不能整包外置**：主仓 agent-* / model-runtime 等包 main 指向 ./src/index.ts
# （无扩展名 import），Node 直接 import 跑不了。只外置有 dist 的 dev-* / rpc / tools / remote；
# agent-* 交给 esbuild bundle（+ `zod` 外置保单实例，与 rpc 的 zod 补丁同一份）。
# `--banner` 的 createRequire 是必需的：bundle 里的 CJS 依赖会 require('path') 等内置模块，
# 不加就报 `Dynamic require of "path" is not supported`。
_build_server() {
  local d; d="$(_build_dir)"
  run npx esbuild server.ts --bundle --platform=node --format=esm --target=node22 \
    --external:electron \
    "--external:@diy-agent/dev-*" \
    "--external:@diy-agent/rpc" "--external:@diy-agent/rpc/*" \
    "--external:@diy-agent/tools" "--external:@diy-agent/tools/*" \
    "--external:@diy-agent/remote" \
    --external:zod \
    "--banner:js=import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" \
    --outfile="$d/server/index.mjs"
}

# electron 的其余参数（`--` 之后原样透传）
_REST=()

# 起实例：产物固定 build/app，变体决定运行参数与缺省数据根。
#   $1 = 变体（lab / staging）  $2 = 环境（development / production）
#   DIY_DEV_HOME / DIY_DEV_NAME 由 run.* 的 --home / --name 传全局（见下）
_run_variant() {
  local variant="$1" env="$2" force="${3:-0}"
  _ensure_electron
  # 只有首次（产物缺失）或显式 `--build` 才编；日常 `dev` 直接起产物。
  if ((force)) || ! _has_app_build; then
    build
  fi
  local d; d="$(_build_dir)"
  # 数据根：--home 显式优先；否则缺省 build/<variant>/home
  local home="${DIY_DEV_HOME:-}"
  home="${home:-$(_home_dir "$variant")}"
  run mkdir -p "$home"
  echo "${info}产物：${d}（与变体无关）${reset}"
  echo "${info}数据根：${home}（变体 ${variant}）${reset}"
  # DIY_LAUNCH = 这条启动命令的 id（注册表里的元数据 + 窗口标题的实例 URI）。
  # ##518：**不再有 `<variant>/<slot>`** —— launch 就是 app.yaml 里的条目名，slot 取消。
  local launch="$variant"
  # DIY_INSTANCE_NAME = 实例自报名字（人认得出的那个）；没给就让 diy-app 退化成 <app>#<pid>。
  run env DIY_HOME="$home" DIY_VARIANT="$variant" DIY_ENV="$env" DIY_LAUNCH="$launch" \
    ${DIY_DEV_NAME:+DIY_INSTANCE_NAME="$DIY_DEV_NAME"} npx electron "$d/main/index.mjs" "${_REST[@]}"
}

#: 跑 lab（试验）实例：development + CDP + 副屏
#: 用法: ./sha.sh run.lab [--home <数据根>] [--name <实例名>]
#: 产物固定 build/app；数据根缺省 build/lab/home。再起一份就显式给 --home（新根）+ --name。
sha.def "run.lab" --opt "--home:string::数据根（缺省 build/lab/home）" --opt "--name:string::实例自报名字" --opt "--build:bool:启动前强制重建" --desc "跑 lab 实例"
run.lab() {
  local home name build
  sha.parse "$@" || return $?
  DIY_DEV_HOME="$home" DIY_DEV_NAME="$name" _run_variant lab development "${build:-0}"
}

#: 跑 staging（预生产）实例：prod 构建 + 隔离数据根
#: 用法: ./sha.sh run.staging [--home <数据根>] [--name <实例名>]
#: `prod` 一词只留给真正的生产（~/.diy）；这里跑的是 prod 产物 + build/staging/home。
sha.def "run.staging" --opt "--home:string::数据根（缺省 build/staging/home）" --opt "--name:string::实例自报名字" --opt "--build:bool:启动前强制重建" --desc "跑 staging 实例"
run.staging() {
  local home name build
  sha.parse "$@" || return $?
  DIY_DEV_HOME="$home" DIY_DEV_NAME="$name" _run_variant staging production "${build:-0}"
}

# ⚠️ `sha.def` 必须在 `#:` 注释块**之前**：帮助提取器只认「紧邻函数定义」的连续 `#:` 块，
# 中间夹一行非注释就整块失效（症状：`-h` 里只有 usage + options，detail 一行不显示）。
sha.def "web" --opt "--port:string::端口（缺省 0 = 内核分配）" --opt "--home:string::数据根（缺省 build/web/home）" --desc "起 web 形态（浏览器）"
#: 起 web 形态（##531）：单端口同时发页面与 /rpc，浏览器直接打开，不启 electron
#: 用法: ./sha.sh web [--port <端口>] [--home <数据根>]
#: 停：前台 Ctrl-C；后台起的 `pkill -f 'build/app/server/index.mjs'`。
#: 只编界面 + server，**不**编 main/preload（那两个要 electron 壳，`dev web` 用不上）。
web() {
  local port home
  sha.parse "$@" || return $?
  _ensure_web_build
  local d; d="$(_build_dir)"
  echo "${info}web：产物 ${d}（数据根 ${home:-$(_repo_root)/build/web/home}）${reset}"
  run env ${home:+DIY_HOME="$home"} ${port:+DIY_PORT="$port"} node "$d/server/index.mjs"
}

#: 只备齐 web 要的那几件（界面 + server），**不碰** electron 侧。
#:
#: 为什么不复用 `build`：`build` 还编 `main.ts` / `preload.ts`，那两个 import
#: `@diy-agent/workbench`（electron 壳）→ 连带解析 `@diy-agent/rpc` 的 dist。
#: 而 dev 仓的 `@diy-agent/*` 是 `file:` 指向**主仓**，主仓 node_modules 又可能指向别的 worktree
#: （实测 2026-12-07：主仓 `node_modules/@diy-agent/rpc` → `diy.worktrees/46-envelope-port/…`，
#: 那边没 dist）⇒ `dev web` 在根本用不到 electron 的地方失败：
#: `Could not resolve "@diy-agent/rpc" ... "./dist/index.js" was not found`。
#: web 形态要的就是「浏览器能跑的那份 + 一个 node 服务」，别让它依赖 electron 的构建链。
_ensure_web_build() {
  local d; d="$(_build_dir)"
  run npx tsc -p tsconfig.build.json
  # 每次都重打依赖包 lib + 界面 + server：只在缺 index.html 时打的话，改完 UI 再 `dev web`
  # 看到的还是旧产物（实测：改完观测页后不生效）。这一步才几秒，不值得省。
  _build_deps
  _build_renderer
  _build_server
}

#: 弃用：等价于 `run lab`
lab() { run.lab "$@"; }
#: 弃用：等价于 `run staging`
staging() { run.staging "$@"; }

#: 只类型检查
typecheck() { run npx tsc -p tsconfig.json; }
lint() { run npx oxlint .; }
lint-fix() { run npx oxlint --fix .; }
fmt() { run npx oxfmt --check .; }
fmt-fix() { run npx oxfmt --write .; }

####################################################################################
# app —— 多实例管理（##518）：new / list / stop
#
# 为什么要有这一层：`run.lab` 在前台占着终端，而「再起一份做 A/B 测试」是日常需求。
# 这一层只管**后台起 / 列 / 停**。
#
# ##518 用户裁：**没有槽位**。多份实例 = 多个数据根 + 各自的名字，都由人显式给
# （`app new --home <新根> --name <名字>`）；缺省根的实例在跑就拒绝，不自动编号。
####################################################################################

_reg_dir() { echo "${DIY_DEV_HOME:-$HOME/.diy/dev}/apps"; }

# 本 worktree 的在跑实例：每行 `name<TAB>pid<TAB>home`（name 取实例自报，没名字就 pid）
_running() {
  local reg repo; reg="$(_reg_dir)"; repo="$(_repo_root)"
  [ -d "$reg" ] || return 0
  node -e '
    const { readdirSync, readFileSync } = require("node:fs");
    const [dir, repo] = process.argv.slice(1);
    const out = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      let rec;
      try { rec = JSON.parse(readFileSync(`${dir}/${name}`, "utf-8")); } catch { continue; }
      if (rec.app !== "diy-dev" || rec.worktree !== repo) continue;
      try { process.kill(rec.pid, 0); } catch { continue; } // 死记录不算
      out.push([String(rec.name ?? rec.launch ?? ""), String(rec.pid), String(rec.diyHome ?? "")]);
    }
    out.sort((a, b) => a[1].localeCompare(b[1]));
    for (const row of out) console.log(row.join("\t"));
  ' "$reg" "$repo"
}

#: 列出本 worktree 在跑的实例（名字 / pid / 数据根）
#: 用法: ./sha.sh app list
app.list() {
  echo "${info}在跑的实例（worktree: $(_repo_root)）${reset}"
  _running | while IFS=$'\t' read -r name pid home; do
    printf '  %-16s pid %-8s %s\n' "${name:-pid $pid}" "$pid" "$home"
  done
}

#: 起一份新实例：后台跑（立刻回到提示符）
#: 用法: ./sha.sh app new [--launch lab] [--home <数据根>] [--name <实例名>]
#: 缺省数据根上已有实例在跑 ⇒ 拒绝（不自动编号）：再起一份请显式给 --home + --name。
sha.def "app.new" --opt "--launch:string=lab:入口（lab / staging）" --opt "--home:string::数据根（缺省 build/<launch>/home）" --opt "--name:string::实例自报名字" --desc "起一份新实例"
app.new() {
  local launch home name
  sha.parse "$@" || return $?
  local root; root="$(_repo_root)"
  local target; target="${home:-$(_home_dir "$launch")}"
  if _running | cut -f3 | grep -qxF "$target"; then
    echo "该数据根已有实例在跑：$target" >&2
    echo "  再起一份请显式给不同数据根：./sha.sh app new --launch $launch --home $root/build/$launch/alt/home --name <名字>" >&2
    return 1
  fi
  local slug; slug="$(basename "$target")"
  local log="$root/build/${launch}/${slug}.log"
  run mkdir -p "$root/build/${launch}" "$target"
  echo "${info}新实例：${launch} @ ${target}（日志 ${log}）${reset}"
  local args=(run "$launch" --home "$target")
  [ -n "$name" ] && args+=(--name "$name")
  nohup "$SCRIPT_DIR/sha.sh" "${args[@]}" > "$log" 2>&1 < /dev/null &
  echo "  已后台启动（pid $!）→ ./sha.sh app list 看状态，app stop <名字|pid> 停它"
}

#: 停一份实例：实例名 / pid / all
#: 用法: ./sha.sh app stop <TARGET>
sha.def "app.stop" --arg "TARGET!:槽位名 / pid / all" --desc "停实例"
app.stop() {
  local TARGET
  sha.parse "$@" || return $?
  local rows; rows="$(_running)"
  if [ "$TARGET" = "all" ]; then
    printf '%s\n' "$rows" | while IFS=$'\t' read -r name pid home; do
      [ -n "$pid" ] && { kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null; echo "  已停 ${name:-pid $pid} (pid ${pid})"; }
    done
    return 0
  fi
  local pid
  pid="$(printf '%s\n' "$rows" | awk -F'\t' -v t="$TARGET" '$1==t || $2==t {print $2; exit}')"
  [ -n "$pid" ] || { echo "找不到目标：$TARGET（用 app list 看看有什么）" >&2; return 1; }
  kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  echo "  已停 ${TARGET}（pid ${pid}）"
}

sha "$@"
