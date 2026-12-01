// main.ts — Electron 主进程入口（dev 启动器的装配入口）。
//
// 只做装配：窗口 / IPC / 插件由外壳（@diy-agent/workbench）负责，本文件只交清单。
// 窗口落点与「启动不抢焦点」也由外壳按环境变量统一处理（dev 环境自动开在副屏）。

import { app } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TracesManager, readOtlpEndpointSync, repoRootOf, setOtelEndpointProvider } from "@diy-agent/dev-core";
import { acquireSingleInstance, cdpSwitchValue, configureUserData, createWorkbench, updateSelfRecord } from "@diy-agent/workbench";
import { ensureIdentity } from "@diy-agent/remote/node";
import { startPingServer } from "@diy-agent/remote/node";
import { ChannelServerBinding, type EnvelopeTransport } from "@diy-agent/rpc";
import { bindFsHandlers } from "@diy-agent/dev-fs";
import { ipcMain } from "electron";
import { ASSEMBLY } from "./index.js";

// lab 变体开 CDP。**端口不再写死**（##518）：写死 9223 时，第二个 dev 实例会
// `bind() failed: Address already in use`，CDP 静默不可用（实例照常注册，人以为能 attach）。
// 现在与 diy-app 同构：缺省 `0`（Chromium 自己挑空闲端口），实际端口从
// `<userData>/DevToolsActivePort` 读（口径收在 @diy-agent/workbench 的 cdp.ts）。
// 必须在 app ready 之前 append。
const cdpFromArgv = process.argv.some((arg) => arg.startsWith("--remote-debugging-port"));
if (process.env["DIY_VARIANT"] === "lab" && !cdpFromArgv) {
    app.commandLine.appendSwitch("remote-debugging-port", cdpSwitchValue());
}

const here = dirname(fileURLToPath(import.meta.url)); // build/<variant>/main

// ── 实例运行空间（##518 用户口径：独占的粒度 = 数据根）────────────────────────
// 顺序不能变：先 setPath("userData") 再取锁。之前 dev 什么都没设，所有实例共用缺省 userData ⇒
// 锁与 DevToolsActivePort 都是全局的（第二个实例既不真互斥、又可能读到别人的 CDP 端口）。
const home = process.env["DIY_HOME"] ?? join(app.getPath("appData"), "diy-dev");
configureUserData(app, home);
if (!acquireSingleInstance(app)) {
    // 拿不到锁：已经有一份在这个数据根上跑。诊断文案由 workbench 给（活实例 / 陈旧锁 / 跨机）。
    app.quit();
}

// ⚠️ 不要用顶层 await（Electron 的 ESM 入口里会让 app ready 永不触发，见 apps/chat 的同一条注释）
app.whenReady().then(() => {
    // 单实例锁诊断（##518：与 diy-app / CLI 同一套判定，实现在 @diy-agent/workbench）
    // 「关窗后常驻 / 陈旧锁 / 跨机锁」三种处境以前是沉默失败：再起一次就悄无声息地退，谁也不说为什么。
    void (async () => {
        const { SINGLETON_LOCK, classifyLock, lockAdvice, readLock } = await import("@diy-agent/workbench/single-instance");
        const lockPath = join(app.getPath("userData"), SINGLETON_LOCK);
        const situation = classifyLock(readLock(lockPath));
        if (situation.kind !== "free") console.warn(`[dev] ${lockAdvice(situation, lockPath)}`);
    })();
    // Chromium 异步写 DevToolsActivePort：轮询几次再打，避免日志里出现空地址
    // ── 对外 HTTP 面（##518 用户口径：后面 app 都要接 remote，HTTP 是必需的）────────
    // 只开 /ping（无鉴权，缺省绑回环）：远程发现器靠它认出「这台机器上有个 diy-dev」。
    // 拿到实际端口后**回填注册表** —— 否则 `instances ls` / 远程发现永远看不到它。
    void startPingServer({
        identity: ensureIdentity(home, { appName: "diy-dev" }).identity,
        variant: process.env["DIY_VARIANT"] ?? "lab",
        version: "0.1.0",
    })
        .then((server) => {
            updateSelfRecord({ pingPort: server.port });
            console.log(`[dev] /ping http://${server.host}:${String(server.port)}/ping（已回填注册表）`);
        })
        .catch((e: unknown) => console.warn("[dev] /ping 起不来（远程发现看不到本实例）：", e));

    void (async () => {
        const { waitDevToolsPort } = await import("@diy-agent/workbench");
        const port = await waitDevToolsPort(app.getPath("userData"));
        console.log(port === null ? "[dev] CDP 未启用" : `[dev] CDP ws://127.0.0.1:${String(port)}/devtools/browser (实际端口见 DevToolsActivePort)`);
    })();
});

// ── 本机调用链库（Jaeger v2）────────────────────────────────────────────
// 两件事，都在这里做（不在 page.ts）：① 自动拉起；② 把 OTLP 端点交给 launchEnv。
//
// 为什么注入点在 main 而不是页面插件：`DevRunner.start()` 是同步 spawn，它需要「现在
// Jaeger 跑着没有」的**同步**答案；桌面启动器是唯一能保证「dev 起来 = 采集起来」的地方。
// 没起 Jaeger 时 `readOtlpEndpointSync` 返回 null ⇒ 不注入任何 OTEL_*（与从前一致）。
const tracesRoot = join(repoRootOf(here), "build", "traces");
setOtelEndpointProvider(() => readOtlpEndpointSync(tracesRoot));

if (process.env["DIY_DEV_TRACES"] !== "0") {
    // 延后 1.5s：先让窗口起来；68MB 二进制的首次下载在后台跑，失败只记日志
    setTimeout(() => {
        const manager = new TracesManager({ rootDir: tracesRoot, log: (line) => console.log(line) });
        void manager
            .start()
            .then((status) => console.log(`[traces] 已自动启动：${status.uiUrl}（OTLP ${status.otlpHttpUrl}）`))
            .catch((error: unknown) => {
                console.warn(
                    "[traces] 自动启动失败（./sha.sh traces start 可手动重试）：",
                    error instanceof Error ? error.message : String(error),
                );
            });
    }, 1500).unref?.();
}

createWorkbench({
    title: ASSEMBLY.title,
    // 实例注册表里的 app 短名：它自己也该出现在「谁活着」里
    app: "diy-dev",
    // launch = app.yaml 里那条启动命令（dev 启动器拉起的会注入 DIY_LAUNCH）；
    // 手工 `./sha.sh lab` 没有这个变量 ⇒ 缺省 lab，否则注册表里 launch=null，启动器永远显示「未启动」
    launch: process.env["DIY_LAUNCH"] ?? "lab",
    plugins: ASSEMBLY.plugins,
    preloadFile: join(here, "../preload/index.cjs"),
    // ##518：界面已切到 React（`src-ui/`）；老的手写 DOM 入口连同 dev-page 的 renderer 一起删了。
    rendererFile: join(here, "..", "renderer", "index.html"),
    width: 1180,
    height: 820,
})
    .then((workbench) => {
        // 文件能力（##518）：@diy-agent/rpc 的 electron 传输 —— preload 递出 transport，
        // 这里把 dev-fs 的三个方法绑上去。页面方法表（page:invoke）不受影响，两者并存。
        // main 侧 transport 自己写（不用 @diy-agent/rpc/electron）：那个模块顶层同时 import 了
        // ipcRenderer，而主进程的 electron 没有这个导出 ⇒ 加载即 SyntaxError。
        // 语义与它一致：同名 channel、webContents.send 下行、ipcMain.on 上行、窗口销毁即 onClose。
        const FS_CHANNEL = "dev-fs-rpc";
        const mainTransport: EnvelopeTransport = (() => {
            const handlers = new Set<(msg: unknown) => void>();
            const close = new Set<() => void>();
            ipcMain.on(FS_CHANNEL, (_event, payload: unknown) => {
                for (const handler of handlers) handler(payload);
            });
            const contents = () => workbench.window()?.webContents;
            contents()?.on("destroyed", () => {
                for (const cb of close) cb();
            });
            return {
                send: (payload: unknown) => {
                    try {
                        contents()?.send(FS_CHANNEL, payload);
                    } catch {
                        for (const cb of close) cb();
                    }
                },
                on: (handler: (msg: never) => void) => {
                    handlers.add(handler as (msg: unknown) => void);
                    return () => handlers.delete(handler as (msg: unknown) => void);
                },
                onClose: (cb: () => void) => {
                    close.add(cb);
                    return () => close.delete(cb);
                },
            };
        })();
        const binding = new ChannelServerBinding(mainTransport);
        bindFsHandlers(binding);
        app.once("will-quit", () => binding.destroy());
        app.on("window-all-closed", () => {
            workbench.dispose();
            app.quit();
        });
    })
    .catch((cause: unknown) => {
        console.error("✗ 工作台启动失败：", cause);
        app.exit(1);
    });
