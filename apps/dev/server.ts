// server.ts —— web 形态的装配入口（##531）：`dev web` 起的就是这个。
//
// 只做三件装配，不含业务：
//   1. 有哪些页面（`@diy-agent/dev-page` 的 pages —— 与 Electron 版是同一份方法表）
//   2. 页面产物在哪（`build/app/renderer`，esbuild + tailwind 编出来那三件）
//   3. 同一根 ws 上再挂 dev-fs（文件读写：浏览器里没有 preload，只能由服务端代劳）
//
// 数据根：`--home` 显式 > `DIY_HOME` > `build/web/home`。它只用于身份自报与 ref 镜像，
// 不参与实例注册（web 形态不抢 Electron 版的单实例锁 —— 两者可以同时活着）。

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { repoRootOf } from "@diy-agent/dev-core";
import { bindFsHandlers } from "@diy-agent/dev-fs";
import { startDevServer } from "@diy-agent/dev-server";
import * as devPage from "@diy-agent/dev-page";

const here = dirname(fileURLToPath(import.meta.url)); // build/app/server
const worktree = repoRootOf();
const home = resolve(process.env["DIY_HOME"] ?? join(worktree, "build", "web", "home"));

/** --port / --home 之外的参数面就这两条：端口透传，其余走环境变量 */
function argOf(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? undefined : process.argv[index + 1];
}

const portRaw = argOf("port") ?? process.env["DIY_PORT"];
const port = portRaw === undefined || portRaw === "" ? 0 : Number(portRaw);
if (!Number.isInteger(port) || port < 0) {
    console.error(`[dev] --port 不是合法端口：${String(portRaw)}`);
    process.exit(2);
}

const rendererDir = join(here, "..", "renderer");
if (!existsSync(join(rendererDir, "index.html"))) {
    console.error(
        `[dev] 缺界面产物：${rendererDir}\n  先构建：cd ${worktree}/apps/dev && ./sha.sh build`,
    );
    process.exit(1);
}

const server = await startDevServer({
    pages: devPage.pages,
    rendererDir,
    port,
    home,
    worktree,
    version: "0.1.0",
    // 文件能力：与 Electron 版同一个实现（dev-fs），只是 transport 从 ipc 换成这条 ws
    bind: (binding) => {
        bindFsHandlers(binding);
    },
});

console.log(`[dev] 打开 ${server.url}（Ctrl-C 停）`);

/** Ctrl-C / kill：先关连接再退，避免端口残留（`server.close` 会等 ws 掉线） */
let stopping = false;
const stop = (): void => {
    if (stopping) return;
    stopping = true;
    console.log("\n[dev] 正在停止…");
    void server.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
