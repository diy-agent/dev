#!/usr/bin/env bash
#
# pkgs/dev-ui —— React 渲染层（store / slots / rpc 客户端）
#
# ── 执行链 ──────────────────────────────────────
# sha.sh → source ../../sha.common.sh → source vendor/sha/sha.bash
#

# shellcheck disable=SC2329,SC2317,SC2034
set -o errtrace -o errexit -o functrace -o pipefail
shopt -s globstar extglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "../../sha.common.sh"

clean() { run rm -rf ./dist ./build ./lib; }
sync() { :; }
check() { typecheck; lint; }
fix() { fmt-fix; lint-fix; }

typecheck() { run npx tsc -p tsconfig.build.json; }
lint() { run npx oxlint src/ tests/; }
lint-fix() { run npx oxlint --fix src/ tests/; }
fmt() { run npx oxfmt --check src/ tests/; }
fmt-fix() { run npx oxfmt --write src/ tests/; }

test() { run npx vitest run "$@"; }
test-unit() { run npx vitest run "$@"; }
test-watch() { run npx vitest "$@"; }

sha "$@"
