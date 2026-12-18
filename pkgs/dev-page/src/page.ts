// page.ts — 主进程侧的页面插件：静态发现 + 运行时对账 + 启停 / 打开 / 跑命令。
//
// 分工（##502 第二轮；##508 从 apps/dev 搬进本包）：
//   · 静态清单：`@diy-agent/dev-core` 的 discovery（git worktree list × apps/*/app.yaml）—— 不读注册表
//   · 动态状态：dev-core 的 instances（注册表按 `(worktree, app, launch)` 对上）
//   · 动作：dev-core 的 actions（spawn / kill / 打开 / 白名单命令）
//
// renderer 只负责画 DOM 与调 `page:invoke`；spawn / kill / 读注册表都是宿主能力。

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { repoRootOf } from "@diy-agent/dev-core";
import type { PageContribution } from "./types.js";
import { refMethods } from "./ref-page.js";
import {
    BugsinkManager,
    BUGSINK_METHODS,
    DevRunner,
    DEFAULT_HOME,
    DEV_METHODS,
    EVENTS_METHODS,
    EventsManager,
    METRICS_METHODS,
    MetricsManager,
    TRACES_METHODS,
    TracesManager,
    defaultBugsinkInstallDir,
    buildSnapshot,
    targetsOfSnapshot,
    cdpUrl,
    devLogDir,
    discoverAppsIn,
    focusPid,
    isBuildCommand,
    isOpenMode,
    launchKey,
    listWorktrees,
    deriveHome,
    matchRecord,
    memoryOf,
    openPath,
    readOtlpEndpointSync,
    readRecords,
    setOtelEndpointProvider,
    registryDir,
    type AppSpec,
    type DevSnapshot,
    type LaunchRef,
} from "@diy-agent/dev-core";

const runner = new DevRunner(devLogDir());

/** 仓库根：从产物目录往上找到带 `.git` 的那一层（worktree / 主仓都能命中） */
export const REPO_ROOT = repoRootOf();

/**
 * 本机指标库（VictoriaMetrics）：生命周期由 dev 管，存储在本仓 `build/metrics/`
 * （被 .gitignore 收；换 worktree 不串数据）。UI 的「监控」页只调这层方法。
 */
const metricsManager = new MetricsManager({
    rootDir: join(REPO_ROOT, "build", "metrics"),
    // panel 定义（diy2-overview.json）—— 自绘观测页读它；不再拷给 vmui
    dashboardsDir: join(REPO_ROOT, "pkgs", "dev-core", "dashboards"),
    log: (line) => console.log(line),
});

/**
 * 本机崩溃收集（Bugsink）：管理已从 diy2 的受管服务挪到 dev（#101，用户 2026-12-15）。
 *
 * 运行状态落本仓 `build/bugsink/`（pid / 日志 / status.json）；安装目录（venv + app + db）
 * 仍在设备目录 `~/.diy2/monitor/bugsink`（别删；dev-core 的 BugsinkManager 负责修 venv 解释器链接）。
 * 它和 diy2 的 `monitor-config` 的关系：diy2 仍从自己那份 `service.json`（autoStart=false）读 DSN，
 * 而服务在跑与否看的是 8765 端口健康 —— dev 把 Bugsink 拉起来，diy2 就认领到它。
 */
const bugsinkManager = new BugsinkManager({
    rootDir: join(REPO_ROOT, "build", "bugsink"),
    installDir: defaultBugsinkInstallDir(),
    log: (line) => console.log(line),
});

/**
 * 本机调用链库（Jaeger v2）：生命周期由 dev 管，数据在本仓 `build/traces/`。
 *
 * 原来只建在 `apps/dev/main.ts`（Electron 壳才起）；现在与 metrics / bugsink 同一个口径挪进本页：
 * `dev web` 形态也自动拉起，UI / CLI / agent 共用同一份 status。
 */
const tracesRoot = join(REPO_ROOT, "build", "traces");
const tracesManager = new TracesManager({ rootDir: tracesRoot, log: (line) => console.log(line) });

/**
 * 事件流（跨实例调用级明细，dev「运转」页用）：读各实例 home 的本地 trace jsonl，
 * 增量解析；页面轮询 `EVENTS_METHODS.rows` 这条 RPC。只读已落盘的文件，无生命周期。
 */
const eventsManager = new EventsManager();

/** launchEnv 同步读 OTLP 端点（不能 await）：没起 Jaeger 就不注入任何 OTEL_* */
setOtelEndpointProvider(() => readOtlpEndpointSync(tracesRoot));

/** 静态发现的结果（每次 snapshot 都重扫：新加 app.yaml / 新开 worktree 立刻出现） */
interface Discovery {
    readonly worktrees: ReturnType<typeof listWorktrees>;
    readonly appsByWorktree: Map<string, readonly AppSpec[]>;
    /** worktree 路径 → 它所属的仓库根（多仓库合并扫描时区分归属） */
    readonly repoByWorktree: Map<string, string>;
    readonly problems: readonly string[];
}

/**
 * 额外要扫的仓库根。
 *
 * 为什么需要：`_diy` 与主仓 `diy` 是两个独立 git 仓，`git worktree list` 只看自己那个。
 * 但 dev 启动器的职责是「本机有哪些 app 可以起」—— 主仓的 apps（chat / diy-app / minimal / web）
 * 同样该出现在同一张表里。
 *
 * 来源：`DIY_DEV_EXTRA_REPOS`（冒号分隔）优先；否则默认扫同级 `../diy`（存在 apps/ 才算）。
 */
function extraRepoRoots(): string[] {
    const env = process.env["DIY_DEV_EXTRA_REPOS"];
    if (env !== undefined && env !== "") {
        return env
            .split(":")
            .map((x) => x.trim())
            .filter((x) => x !== "");
    }
    const sibling = join(REPO_ROOT, "..", "diy");
    return existsSync(join(sibling, "apps")) ? [sibling] : [];
}

function discover(): Discovery {
    const roots = [REPO_ROOT, ...extraRepoRoots()];
    const worktrees = roots.flatMap((root) => listWorktrees(root));
    const appsByWorktree = new Map<string, readonly AppSpec[]>();
    // 归属必须在这里记：一旦 flatMap 合并，`git worktree list` 的来源就丢了 ——
    // `_diy` 与主仓 `diy` 是两个独立 git 仓，混成一张表就分不清谁是谁（UI 无法按仓库分表）。
    const repoByWorktree = new Map<string, string>();
    const problems: string[] = [];
    for (const root of roots) {
        for (const worktree of listWorktrees(root)) repoByWorktree.set(worktree.path, root);
    }
    for (const worktree of worktrees) {
        const found = discoverAppsIn(worktree.path);
        appsByWorktree.set(worktree.path, found.apps);
        problems.push(...found.problems);
    }
    return { worktrees, appsByWorktree, repoByWorktree, problems };
}

function builtOf(worktree: string): boolean {
    return existsSync(join(worktree, "build"));
}

export function snapshot(): DevSnapshot {
    const found = discover();
    const snap = buildSnapshot(found.worktrees, {
        repoRoot: REPO_ROOT,
        worktrees: found.worktrees,
        repoOf: (worktree) => found.repoByWorktree.get(worktree) ?? REPO_ROOT,
        appsOf: (worktree) => found.appsByWorktree.get(worktree) ?? [],
        records: readRecords(registryDir()),
        starting: runner.starting(),
        problems: found.problems,
        builtOf,
        memOf: memoryOf,
        registry: registryDir(),
    });
    // 快照是 UI 的 1s 心跳：顺手把「哪些实例现在有 /metrics」同步给 VM（内部 2s 去重）。
    // fire-and-forget：抓取目标同步失败不能影响实例列表。
    void metricsManager.syncTargets(targetsOfSnapshot(snap)).catch(() => undefined);
    return snap;
}

/** 解析 `(worktree, app, launch)` 三元组，拿到静态声明（找不到 = 参数不对） */
function resolveLaunch(ref: LaunchRef): { app: AppSpec; launch: AppSpec["launches"][number] } | null {
    const found = discoverAppsIn(ref.worktree).apps.find((app) => app.name === ref.app);
    if (found === undefined) return null;
    const launch = found.launches.find((item) => item.id === ref.launch);
    if (launch === undefined) return null;
    return { app: found, launch };
}

function recordOf(ref: LaunchRef) {
    return readRecords(registryDir()).find((rec) => matchRecord(rec, ref)) ?? null;
}

export function startLaunch(ref: LaunchRef): {
    ok: boolean;
    pid: number | null;
    logFile: string;
    reason: string;
} {
    const resolved = resolveLaunch(ref);
    if (resolved === null)
        return {
            ok: false,
            pid: null,
            logFile: "",
            reason: `没有这个 launch：${ref.app}.${ref.launch}`,
        };
    const started = runner.start({
        key: launchKey(ref.worktree, ref.app, ref.launch),
        appDir: resolved.app.dir,
        launch: resolved.launch,
        // 数据根：显式声明优先（例外），否则按 launch 推导 build/<launch>/home（##518：slot 取消）。
        home:
            resolved.launch.home !== undefined && resolved.launch.home !== ""
                ? resolve(ref.worktree, resolved.launch.home)
                : deriveHome(ref.worktree, resolved.launch.id),
    });
    // ##518 用户口径：启动的输出也要像 build 等命令一样进「命令输出」面板 ——
    // 否则点了启动只看到「启动中…」，构建失败 / 端口被占全在日志文件里，谁也看不见。
    if (started.pid !== null) {
        runner.watchLog(launchKey(ref.worktree, ref.app, ref.launch), started.logFile, `启动 ${ref.app}.${ref.launch}`);
    }
    return {
        ok: started.pid !== null,
        pid: started.pid,
        logFile: started.logFile,
        reason: started.pid === null ? "spawn 没有拿到 pid" : `已启动（pid ${started.pid}）`,
    };
}

export async function stopLaunch(
    ref: LaunchRef & { pid?: number },
): Promise<{ ok: boolean; killed: number[]; forced: boolean; reason: string }> {
    const resolved = resolveLaunch(ref);
    if (resolved === null)
        return {
            ok: false,
            killed: [],
            forced: false,
            reason: `没有这个 launch：${ref.app}.${ref.launch}`,
        };
    const key = launchKey(ref.worktree, ref.app, ref.launch);
    // 多实例（lab/1、lab/2）：带上 pid 就精确杀那一份；不带就按 launch 找第一份
    const records = readRecords(registryDir());
    const record = typeof ref.pid === "number" ? (records.find((item) => item.pid === ref.pid) ?? null) : recordOf(ref);
    if (record === null && !runner.starting().has(key)) {
        return { ok: false, killed: [], forced: false, reason: "该 launch 没有在运行" };
    }
    const result = await runner.stop(key, record);
    return {
        ok: true,
        killed: result.killed,
        forced: result.forced,
        reason: `已发 SIGTERM：${result.killed.join(", ") || "（无）"}${result.forced ? "；未退出，已 SIGKILL" : ""}`,
    };
}

export function focusLaunch(ref: LaunchRef): { ok: boolean; reason: string } {
    if (resolveLaunch(ref) === null) return { ok: false, reason: `没有这个 launch：${ref.app}.${ref.launch}` };
    const record = recordOf(ref);
    if (record === null) return { ok: false, reason: "该 launch 没有在运行" };
    return focusPid(record.pid);
}

/** 打开：URL（浏览器）或某个路径（app 目录 / worktree 根 / app.yaml / 数据根） */
export function openTarget(args: unknown): { ok: boolean; reason: string } {
    const input = (args ?? {}) as {
        url?: unknown;
        which?: unknown;
        worktree?: unknown;
        app?: unknown;
        launch?: unknown;
        mode?: unknown;
    };
    if (typeof input.url === "string" && input.url !== "") {
        return openPath(input.url, "finder");
    }
    if (typeof input.worktree !== "string" || typeof input.app !== "string") {
        return { ok: false, reason: "open 需要 url 或 (worktree, app, which)" };
    }
    if (!isOpenMode(input.mode)) return { ok: false, reason: `不支持打开方式：${String(input.mode)}` };
    const apps = discoverAppsIn(input.worktree).apps;
    const app = apps.find((item) => item.name === input.app);
    if (app === undefined) return { ok: false, reason: `找不到 app：${input.app}` };
    let path: string;
    switch (input.which) {
        case "worktree":
            path = input.worktree;
            break;
        case "yaml":
            path = join(app.dir, "app.yaml");
            break;
        case "home": {
            const launch =
                typeof input.launch === "string" ? app.launches.find((item) => item.id === input.launch) : undefined;
            path = resolve(input.worktree, launch?.home ?? DEFAULT_HOME);
            break;
        }
        case "app":
        default:
            path = app.dir;
            break;
    }
    return openPath(path, input.mode);
}

/**
 * 在**某个 app 目录**里跑白名单命令。
 *
 * `launch` 可选：worktree 详情页按 app 给按钮（build / check / test / sync 都是 app 级的，
 * 不依赖某个 launch），此时 session key 用 `launch=""`，与任何具体 launch 互不干扰。
 */
export function runBuild(args: unknown): ReturnType<DevRunner["run"]> {
    const input = (args ?? {}) as {
        worktree?: unknown;
        app?: unknown;
        launch?: unknown;
        command?: unknown;
    };
    if (typeof input.worktree !== "string" || typeof input.app !== "string" || !isBuildCommand(input.command)) {
        throw new Error(`run 参数不合法（要 worktree + app + 白名单命令）：${JSON.stringify(args)}`);
    }
    const apps = discoverAppsIn(input.worktree).apps;
    const app = apps.find((item) => item.name === input.app);
    if (app === undefined) throw new Error(`找不到 app：${input.app}`);
    const launch = typeof input.launch === "string" ? input.launch : "";
    return runner.run(launchKey(input.worktree, input.app, launch), app.dir, input.command);
}

export function revealCdp(ref: LaunchRef): { ok: boolean; reason: string } {
    const record = recordOf(ref);
    const url = cdpUrl(record?.port ?? null);
    if (url === null) return { ok: false, reason: "该实例没有可用的调试端口（未就绪 / 未注册）" };
    return openPath(url, "finder");
}

/**
 * dev 启动即采集：VictoriaMetrics 默认就跟 dev 一起起来，不再要求人先跑 `metrics start`。
 *
 * 延后 800ms：先让窗口/页面起来，下载与启动在后台；失败只记日志（界面里仍有手动启动按钮），
 * 绝不能因为监控起不来拖垮 dev。`DIY_DEV_METRICS=0` 可关（测试 / 压测）。
 */
if (process.env["VITEST"] === undefined && process.env["DIY_DEV_METRICS"] !== "0") {
    setTimeout(() => {
        void metricsManager
            .start()
            .then(async (status) => {
                await metricsManager.syncTargets(targetsOfSnapshot(snapshot()));
                console.log(`[metrics] 已自动启动：${status.baseUrl}`);
            })
            .catch((error: unknown) => {
                console.warn(
                    "[metrics] 自动启动失败（界面里仍可手动启动）：",
                    error instanceof Error ? error.message : String(error),
                );
            });
    }, 800);
}

/**
 * dev 启动即拉起 Bugsink（跟 VictoriaMetrics / Jaeger 同一个口径）。
 *
 * 延后 1.2s：先让窗口/页面起来；失败只记日志（CLI 仍可手动 start），绝不拖垮 dev。
 * `DIY_DEV_BUGSINK=0` 可关（测试 / 压测）。
 */
if (process.env["VITEST"] === undefined && process.env["DIY_DEV_BUGSINK"] !== "0") {
    setTimeout(() => {
        void bugsinkManager
            .start()
            .then((status) => console.log(`[bugsink] 已自动启动：${status.url}`))
            .catch((error: unknown) => {
                console.warn(
                    "[bugsink] 自动启动失败（./sha.sh bugsink start 可手动重试）：",
                    error instanceof Error ? error.message : String(error),
                );
            });
    }, 1200);
}

/**
 * dev 启动即采集：本机调用链库（Jaeger v2）默认跟 dev 一起起来。
 * 延后 1.5s：先让窗口/页面起来；首次下载 68MB 在后台。`DIY_DEV_TRACES=0` 可关。
 */
if (process.env["VITEST"] === undefined && process.env["DIY_DEV_TRACES"] !== "0") {
    setTimeout(() => {
        void tracesManager
            .start()
            .then((status) => console.log(`[traces] 已自动启动：${status.uiUrl}（OTLP ${status.otlpHttpUrl}）`))
            .catch((error: unknown) => {
                console.warn(
                    "[traces] 自动启动失败（./sha.sh traces start 可手动重试）：",
                    error instanceof Error ? error.message : String(error),
                );
            });
    }, 1500);
}

/** 主进程页面插件（workbench 的 `pages` 形状） */
export const page: PageContribution = {
    id: "dev",
    title: "dev 启动器",
    icon: "⚙",
    methods: {
        // 外部仓库（原「ref」页）并进来（##518）：同一页两个区，方法表合成一张
        ...refMethods,
        [DEV_METHODS.snapshot]: () => snapshot(),
        [DEV_METHODS.start]: (args) => startLaunch(args as LaunchRef),
        [DEV_METHODS.stop]: (args) => stopLaunch(args as LaunchRef),
        [DEV_METHODS.focus]: (args) => focusLaunch(args as LaunchRef),
        [DEV_METHODS.open]: (args) => openTarget(args),
        [DEV_METHODS.run]: (args) => runBuild(args),
        [DEV_METHODS.session]: () => runner.sessionSnapshot(),
        [DEV_METHODS.clearSession]: () => {
            runner.clearSession();
            return { ok: true, reason: "日志已清空" };
        },
        [DEV_METHODS.revealCdp]: (args) => revealCdp(args as LaunchRef),
        // ── 本机指标库（VictoriaMetrics）────────────────────────────────
        [METRICS_METHODS.status]: () => metricsManager.status(),
        [METRICS_METHODS.start]: async () => {
            // 用户点「启动」= 显式意图：无条件拉起，并清掉「人工按停」（否则下次自动拉起仍会跳过）
            await metricsManager.start({ explicit: true });
            await metricsManager.syncTargets(targetsOfSnapshot(snapshot()));
            return metricsManager.status();
        },
        [METRICS_METHODS.stop]: async () => metricsManager.stop(),
        [METRICS_METHODS.open]: async (args) => {
            const which = (args as { which?: unknown } | undefined)?.which;
            const status = await metricsManager.status();
            if (which === "data") return openPath(status.dataDir, "finder");
            if (which === "log") return openPath(status.logFile, "finder");
            if (which === "metrics") return openPath(status.metricsUrl, "finder");
            if (which === "api") return openPath(status.apiUrl, "finder");
            return openPath(status.metricsUrl, "finder");
        },
        // 自绘观测页用：PromQL 区间查询 + panel 清单（按实例过滤）
        [METRICS_METHODS.query]: (args) => metricsManager.query(args as Parameters<MetricsManager["query"]>[0]),
        [METRICS_METHODS.panels]: (args) =>
            metricsManager.overviewPanels((args as { port?: number } | undefined)?.port),

        // ── 事件流（「运转」页：Perspective 跨实例实时图表分析的明细数据）─
        [EVENTS_METHODS.rows]: (args) =>
            eventsManager.snapshot(
                targetsOfSnapshot(snapshot()).map((item) => ({ ...item, home: item.diyHome })),
                (args ?? {}) as { windowMin?: number; limit?: number },
            ),

        // ── 本机调用链库（Jaeger v2）─────────────────────────────
        [TRACES_METHODS.status]: () => tracesManager.status(),
        [TRACES_METHODS.start]: async () => {
            // 用户点「启动」= 显式意图：清掉「人工按停」
            await tracesManager.start({ explicit: true });
            return tracesManager.status();
        },
        [TRACES_METHODS.stop]: async () => tracesManager.stop(),
        [TRACES_METHODS.services]: () => tracesManager.services(),
        [TRACES_METHODS.open]: async (args) => {
            const which = (args as { which?: unknown } | undefined)?.which;
            const status = await tracesManager.status();
            if (which === "data") return openPath(status.dataDir, "finder");
            if (which === "log") return openPath(status.logFile, "finder");
            if (which === "otlp") return openPath(status.otlpHttpUrl, "finder");
            return openPath(status.uiUrl, "finder");
        },
        // ── 本机崩溃收集（Bugsink）───────────────────────────────
        [BUGSINK_METHODS.status]: () => bugsinkManager.status(),
        [BUGSINK_METHODS.start]: () => bugsinkManager.start({ explicit: true }),
        [BUGSINK_METHODS.stop]: () => bugsinkManager.stop(),
        [BUGSINK_METHODS.open]: async (args) => {
            const which = (args as { which?: unknown } | undefined)?.which;
            const status = await bugsinkManager.status();
            if (which === "install") return openPath(status.installDir, "finder");
            if (which === "log") return openPath(status.logFile, "finder");
            return openPath(status.url, "finder");
        },
    },
};

export default page;
