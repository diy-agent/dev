// metrics.ts —— 本机指标库（VictoriaMetrics 单机）的生命周期 + 抓取目标管理。
//
// 为什么是 VictoriaMetrics（不是 Prometheus）：单二进制、自带 vmui、PromQL 兼容、
// 本地 dev 几十 MB 就够。dev 只做四件事，**不重造存储和 UI**：
//   · ensureBinary：按平台下载 pinned release + checksum 校验，缓存到 build/metrics/bin
//   · targets：从运行实例里挑出真正暴露 `/metrics` 的，写成 file_sd 的 targets.json
//   · lifecycle：spawn / 优雅停止 / pid、端口、日志、数据目录都由这一层管
//   · status：UI / CLI / agent 共用同一份结构化状态（含 vmui / API 链接）
//
// 边界：
//   · 只抓 127.0.0.1 上、已知端口的实例；不接受任意 URL
//   · 目标探测成功过就记住它（实例卡住导致 /metrics 超时时不能把它踢出抓取列表）
//   · 下载失败 / VM 启动失败都只回结构化错误，不把 dev 主进程带崩

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { closeSync, existsSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import type {
    DevSnapshot,
    MetricsPanels,
    MetricsQueryInput,
    MetricsStatus,
    MetricsTarget,
    MetricsTargetInput,
} from "./shared.js";
import { isPidAlive, type InstanceRecordLite } from "./instances.js";

const execFileAsync = promisify(execFile);

/** pinned 版本：升级要有人改这里，不允许“悄悄跟最新” */
export const VM_VERSION = "v1.157.0";

/** 自愈：连续自动重启上限（超过就停手等人工，避免「狂拉一个起不来的进程」） */
const MAX_AUTO_RESTARTS = 5;

/** 自愈：稳定运行多久后把重启计数归零（否则跑一整天崩一次也要等 60s） */
const STABLE_AFTER_MS = 60_000;

/**
 * 第 n 次自动重启前要等多久：1s → 2s → 4s → … 上限 60s。
 *
 * 为什么要退避：VM 起不来的常见原因（端口被占 / 数据目录坏 / 二进制被删）**不会**
 * 因为立刻重试就变好；无间隔狂拉只会把日志刷满、把 CPU 吃在 fork 上，人反而看不到原因。
 */
export function restartDelayMs(restarts: number): number {
    const n = Math.max(1, restarts);
    return Math.min(1000 * 2 ** (n - 1), 60_000);
}

export interface MetricsManagerOptions {
    /** 本仓 `build/metrics`（bin / data / scrape / targets / 日志都在这下面） */
    readonly rootDir: string;
    /** 缺省监听端口（被占用会自动顺延） */
    readonly port?: number;
    /** 数据保留（VM `-retentionPeriod`，缺省 3d） */
    readonly retention?: string;
    /** 抓取间隔（缺省 5s） */
    readonly scrapeInterval?: string;
    /** 覆盖二进制路径（测试 / 已有安装） */
    readonly binPath?: string;
    /** 预定义 dashboard 目录（含 index.js + *.json）；给了就在启动时拷进 rootDir/dashboards 并加 VM flag */
    readonly dashboardsDir?: string;
    readonly log?: (line: string) => void;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 平台 → VictoriaMetrics release 资产名（与 release 页一一对应） */
export function vmAssetName(platform: NodeJS.Platform, arch: string, version = VM_VERSION): string {
    const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
    const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
    if (os === null || cpu === null) throw new Error(`VictoriaMetrics 不支持这个平台：${platform}/${arch}`);
    return `victoria-metrics-${os}-${cpu}-${version}.tar.gz`;
}

export function vmDownloadUrl(asset: string, version = VM_VERSION): string {
    return `https://github.com/VictoriaMetrics/VictoriaMetrics/releases/download/${version}/${asset}`;
}

export function vmChecksumUrl(asset: string, version = VM_VERSION): string {
    return vmDownloadUrl(asset.replace(/\.tar\.gz$/, "_checksums.txt"), version);
}

/** 从 checksums.txt 里取指定资产的 sha256（找不到 = null） */
export function checksumOf(text: string, asset: string): string | null {
    for (const line of text.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && parts[1] === asset) return parts[0] ?? null;
    }
    return null;
}

function yamlQuote(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
}

/** scrape.yml：只留 file_sd，targets.json 由 syncTargets 重写 */
export function renderScrapeConfig(targetsFile: string, interval: string): string {
    return [
        "global:",
        `  scrape_interval: ${interval}`,
        "scrape_configs:",
        "  - job_name: diy2",
        "    file_sd_configs:",
        "      - files:",
        `          - ${yamlQuote(targetsFile)}`,
        "",
    ].join("\n");
}

/** 写 targets.json：只放已确认有 `/metrics` 的实例，标签保持低基数 */
export function renderTargetsJson(targets: readonly MetricsTargetInput[]): string {
    const groups = targets.map((target) => {
        const labels: Record<string, string> = {};
        if (target.app !== null && target.app !== undefined && target.app !== "") labels["app"] = target.app;
        if (target.launch !== null && target.launch !== undefined && target.launch !== "")
            labels["launch"] = target.launch;
        // 不放 instance_name：UI 的展示名可能来自 dev 快照（含 `· pid …`），CLI 来自注册表，
        // 两套名字会让同一个实例变成两条 series（实测把 lag 拆成了两份）。稳定身份 = 端口 + app + launch。
        if (target.worktree !== null && target.worktree !== undefined && target.worktree !== "") {
            labels["worktree"] = basename(target.worktree);
        }
        return { targets: [`127.0.0.1:${String(target.port)}`], labels };
    });
    return `${JSON.stringify(groups, null, 2)}\n`;
}

/**
 * dashboard 的 expr 里出现的指标名（PromQL selector 的 metric 部分）。
 * 只认这三种前缀：diy2_ 的本应用指标 + node_exporter 风格的 process_/system_。
 * 过滤版 expr 就是把 matcher 插在这些名字后面；by (...) 里的标签名（le / http_route / …）不命中。
 */
const DASHBOARD_METRIC_RE = /\b(?:diy2|process|system)_[a-zA-Z0-9_]+\b/g;

/** 一个抓取目标在 targets.json 里带的标签（与 renderTargetsJson 同一套口径） */
export function dashboardMatcherOf(target: MetricsTargetInput): string {
    const labels: string[] = [];
    const quote = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    if (target.app !== null && target.app !== undefined && target.app !== "") labels.push(`app="${quote(target.app)}"`);
    if (target.launch !== null && target.launch !== undefined && target.launch !== "")
        labels.push(`launch="${quote(target.launch)}"`);
    if (target.worktree !== null && target.worktree !== undefined && target.worktree !== "")
        labels.push(`worktree="${quote(basename(target.worktree))}"`);
    return labels.length === 0 ? "" : `{${labels.join(", ")}}`;
}

/** 给一条 dashboard expr 加上实例过滤（`matcher` 形如 `{app="diy2", launch="lab"}`；空 = 原样） */
export function filterDashboardExpr(expr: string, matcher: string): string {
    if (matcher === "") return expr;
    return expr.replace(DASHBOARD_METRIC_RE, (name) => `${name}${matcher}`);
}

/** 过滤版 dashboard 的文件名 slug（每个抓取目标一份） */
export function dashboardSlugOf(target: MetricsTargetInput): string {
    const parts = [target.launch ?? "", target.worktree === null || target.worktree === undefined ? "" : basename(target.worktree), String(target.port)];
    return parts
        .join("-")
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/** 从注册表记录推导抓取目标（CLI 用；UI 走 targetsOfSnapshot） */
export function targetsOfRecords(records: readonly InstanceRecordLite[]): MetricsTargetInput[] {
    const out: MetricsTargetInput[] = [];
    for (const record of records) {
        if (record.port === null || record.port <= 0) continue;
        const app = record.app ?? "?";
        const launch = record.launch ?? "?";
        const name =
            record.name !== null && record.name !== "" ? `${app}.${launch} · ${record.name}` : `${app}.${launch}`;
        out.push({
            port: record.port,
            name,
            app: record.app,
            launch: record.launch,
            worktree: record.worktree,
            diyHome: record.diyHome,
            pid: record.pid,
        });
    }
    return out;
}

/** 从 dev 面板快照推导目标（launch 优先于 external；同端口只留一条） */
export function targetsOfSnapshot(snapshot: DevSnapshot): MetricsTargetInput[] {
    const byPort = new Map<number, MetricsTargetInput>();
    const add = (input: MetricsTargetInput): void => {
        if (!byPort.has(input.port)) byPort.set(input.port, input);
    };
    for (const launch of snapshot.launches) {
        const instances =
            launch.instances.length > 0
                ? launch.instances
                : launch.runtime === null
                  ? []
                  : [
                        {
                            pid: launch.runtime.pid,
                            name: "",
                            port: launch.runtime.port,
                            diyHome: launch.home,
                        },
                    ];
        for (const instance of instances) {
            if (instance.port === null) continue;
            const suffix = instance.name !== "" ? ` · ${instance.name}` : "";
            add({
                port: instance.port,
                name: `${launch.app}.${launch.launch}${suffix}`,
                app: launch.app,
                launch: launch.launch,
                worktree: launch.worktree,
                diyHome: instance.diyHome,
                pid: instance.pid,
            });
        }
    }
    for (const item of snapshot.externals) {
        if (item.port === null) continue;
        const app = item.app ?? "external";
        const launch = item.launch ?? "?";
        add({
            port: item.port,
            name: `${app}.${launch} · pid ${String(item.pid)}`,
            app: item.app,
            launch: item.launch,
            worktree: item.worktree,
            diyHome: item.diyHome,
            pid: item.pid,
        });
    }
    return [...byPort.values()];
}

async function portFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const server = createServer();
        server.once("error", () => resolve(false));
        server.once("listening", () => {
            server.close(() => resolve(true));
        });
        server.listen(port, "127.0.0.1");
    });
}

async function findFreePort(start: number): Promise<number> {
    for (let port = start; port < start + 20; port += 1) {
        if (await portFree(port)) return port;
    }
    throw new Error(`从 ${String(start)} 起找 20 个端口都被占用`);
}

async function tailFile(file: string, lines = 12): Promise<string> {
    try {
        const text = await readFile(file, "utf-8");
        return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
    } catch {
        return "";
    }
}

interface ProbeResult {
    readonly ok: boolean;
    readonly error: string | null;
}

export class MetricsManager {
    private readonly rootDir: string;
    private readonly port0: number;
    private readonly retention: string;
    private readonly scrapeInterval: string;
    private readonly binPathOverride: string | undefined;
    private readonly dashboardsDir: string | undefined;
    private readonly log: (line: string) => void;
    /** supervisor.json 是否已读（构造不能 async，改在首次使用时补读） */
    private supervisorLoaded = false;

    private ensurePromise: Promise<string> | null = null;
    private startInFlight: Promise<MetricsStatus> | null = null;
    /** 当前被看护的 VM 子进程（`unref()` 后仍可监听 exit —— 只影响事件循环保持，不影响事件） */
    private child: ChildProcess | undefined;
    /** 正在执行 `stop()`：此时 child 退出是**预期**的，不能触发自愈 */
    private stopping = false;
    /** 连续重启次数（成功运行满 `STABLE_AFTER_MS` 后归零，退避以此计算） */
    private restarts = 0;
    /** 最近一次异常退出的原因（状态里给人看） */
    private lastExit: { at: number; reason: string } | null = null;
    /** 用户意图：`stopped` = 人工按停过，自动拉起时不要违背它 */
    private intent: "running" | "stopped" = "running";
    /** 待执行的退避重启定时器 */
    private restartTimer: NodeJS.Timeout | undefined;
    /** 启动成功后的「稳定」计时器（到点把 restarts 归零） */
    private stableTimer: NodeJS.Timeout | undefined;
    private known = new Map<number, boolean>();
    private targets: MetricsTarget[] = [];
    private lastKey = "";
    private lastSyncAt = 0;
    private syncInFlight: Promise<MetricsStatus> | null = null;

    constructor(options: MetricsManagerOptions) {
        this.rootDir = options.rootDir;
        this.port0 = options.port ?? 8428;
        this.retention = options.retention ?? "3d";
        this.scrapeInterval = options.scrapeInterval ?? "5s";
        this.binPathOverride = options.binPath;
        this.dashboardsDir = options.dashboardsDir;
        this.log = options.log ?? ((line) => console.log(line));
        // 同步读不了就在首次 status 时补 —— 这里用「懒加载标记」，避免构造函数变成 async
        this.supervisorLoaded = false;
    }

    private get binDir(): string {
        return join(this.rootDir, "bin");
    }

    private get binPath(): string {
        return this.binPathOverride ?? join(this.binDir, "victoria-metrics");
    }

    private get versionFile(): string {
        return `${this.binPath}.version`;
    }

    private get dataDir(): string {
        return join(this.rootDir, "data");
    }

    private get dashboardsOutDir(): string {
        return join(this.rootDir, "dashboards");
    }

    /**
     * 每个抓取目标一份过滤版 dashboard（`<stem>--<slug>.json`）：
     *
     * vmui 的预定义 dashboard 没有变量/下拉，但 dashboards 页有「选哪份 dashboard」的选择器 ——
     * 每实例一份（expr 统一带 `{app=…,launch=…,worktree=…}` 过滤），选一份就只看那个实例。
     * 基准的那份（不滤）保留，给「全部实例对比」用。
     */
    private async writeInstanceDashboards(targets: readonly MetricsTargetInput[]): Promise<void> {
        if (this.dashboardsDir === undefined || !existsSync(this.dashboardsDir)) return;
        const templates = (await readdir(this.dashboardsDir)).filter((name) => name.endsWith(".json"));
        const written = new Set<string>();
        await mkdir(this.dashboardsOutDir, { recursive: true });
        for (const name of templates) {
            let base: { title?: string; rows?: { title?: string; panels?: { expr?: string[] }[] }[] };
            try {
                base = JSON.parse(await readFile(join(this.dashboardsDir, name), "utf-8")) as typeof base;
            } catch {
                continue;
            }
            if (typeof base.title !== "string") continue;
            const stem = name.replace(/\.json$/, "");
            for (const target of targets) {
                const matcher = dashboardMatcherOf(target);
                if (matcher === "") continue;
                const file = `${stem}--${dashboardSlugOf(target)}.json`;
                const suffix = [target.launch ?? "", target.worktree === null || target.worktree === undefined ? "" : basename(target.worktree)]
                    .filter((s) => s !== "")
                    .join(" @");
                const variant = {
                    ...base,
                    title: `${base.title}${suffix === "" ? "" : ` · ${suffix}`}`,
                    rows: (base.rows ?? []).map((row) => ({
                        ...row,
                        panels: (row.panels ?? []).map((panel) => ({
                            ...panel,
                            expr: (panel.expr ?? []).map((expr) => filterDashboardExpr(expr, matcher)),
                        })),
                    })),
                };
                await writeFile(join(this.dashboardsOutDir, file), `${JSON.stringify(variant, null, 2)}\n`, "utf-8");
                written.add(file);
            }
        }
        // 清掉上一轮的变体（实例下线 / 换端口后不该继续挂在 dashboards 里）
        try {
            for (const existing of await readdir(this.dashboardsOutDir)) {
                if (existing.includes("--") && existing.endsWith(".json") && !written.has(existing)) {
                    await rm(join(this.dashboardsOutDir, existing), { force: true });
                }
            }
        } catch {
            /* 清理失败不影响主流程 */
        }
    }

    /** 把仓库里的 dashboard 定义拷进 rootDir —— VM 只读这个目录，源码改动下次启动生效 */
    private async syncDashboards(): Promise<boolean> {
        if (this.dashboardsDir === undefined || !existsSync(this.dashboardsDir)) return false;
        await mkdir(this.dashboardsOutDir, { recursive: true });
        const names = (await readdir(this.dashboardsDir)).filter((name) => name.endsWith(".js") || name.endsWith(".json"));
        for (const name of names) {
            await copyFile(join(this.dashboardsDir, name), join(this.dashboardsOutDir, name));
        }
        return names.length > 0;
    }

    private get scrapeFile(): string {
        return join(this.rootDir, "scrape.yml");
    }

    /** 自愈状态（意图 / 重启次数 / 最后原因）：与 status.json 分开，避免被 status() 重建覆盖 */
    private get supervisorFile(): string {
        return join(this.rootDir, "supervisor.json");
    }

    private get targetsFile(): string {
        return join(this.rootDir, "targets.json");
    }

    private get pidFile(): string {
        return join(this.rootDir, "victoria-metrics.pid");
    }

    private get portFile(): string {
        return join(this.rootDir, "port");
    }

    private get logFile(): string {
        return join(this.rootDir, "victoria-metrics.log");
    }

    private async readPid(): Promise<number | null> {
        try {
            const pid = Number((await readFile(this.pidFile, "utf-8")).trim());
            return Number.isInteger(pid) && pid > 0 ? pid : null;
        } catch {
            return null;
        }
    }

    private async readPort(): Promise<number> {
        try {
            const port = Number((await readFile(this.portFile, "utf-8")).trim());
            return Number.isInteger(port) && port > 0 ? port : this.port0;
        } catch {
            return this.port0;
        }
    }

    private async version(): Promise<string | null> {
        try {
            return (await readFile(this.versionFile, "utf-8")).trim() || null;
        } catch {
            return null;
        }
    }

    private async healthy(base: string, timeoutMs = 800): Promise<boolean> {
        try {
            const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(timeoutMs) });
            return res.ok;
        } catch {
            return false;
        }
    }

    private async probe(port: number): Promise<ProbeResult> {
        try {
            const res = await fetch(`http://127.0.0.1:${String(port)}/metrics`, {
                signal: AbortSignal.timeout(1500),
            });
            if (!res.ok) return { ok: false, error: `HTTP ${String(res.status)}` };
            const text = (await res.text()).slice(0, 8192);
            const hasType = /^#\s+(HELP|TYPE)\s/m.test(text);
            return hasType ? { ok: true, error: null } : { ok: false, error: "响应不是 Prometheus 文本格式" };
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    }

    /** 把状态落盘：agent 可以直接读 `build/metrics/status.json`，不必起 tsx */
    private async persistStatus(status: MetricsStatus): Promise<MetricsStatus> {
        try {
            await mkdir(this.rootDir, { recursive: true });
            await writeFile(join(this.rootDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`, "utf-8");
        } catch {
            /* 状态落盘失败不影响主流程 */
        }
        return status;
    }

    async status(): Promise<MetricsStatus> {
        if (!this.supervisorLoaded) {
            this.supervisorLoaded = true;
            await this.loadSupervisor();
        }
        const pid = await this.readPid();
        const alive = pid !== null && isPidAlive(pid);
        const port = await this.readPort();
        const baseUrl = `http://127.0.0.1:${String(port)}`;
        const up = alive && (await this.healthy(baseUrl));
        const version = await this.version();
        let error: string | null = null;
        if (alive && !up) error = "进程在，但 /health 不通（可能正在启动 / 卡住）";
        if (!alive && pid !== null) error = "pid 文件还在，但进程已经退出";
        return {
            running: up,
            pid: alive ? pid : null,
            version,
            baseUrl,
            vmuiUrl: `${baseUrl}/vmui/`,
            apiUrl: `${baseUrl}/api/v1`,
            metricsUrl: `${baseUrl}/metrics`,
            dataDir: this.dataDir,
            scrapeConfig: this.scrapeFile,
            logFile: this.logFile,
            retention: this.retention,
            scrapeInterval: this.scrapeInterval,
            targets: this.targets,
            error,
            supervise: {
                intent: this.intent,
                restarts: this.restarts,
                lastExit: this.lastExit,
                maxAutoRestarts: MAX_AUTO_RESTARTS,
            },
            agent: {
                baseUrl: `${baseUrl}/api/v1`,
                mcpEnv: `PROM_MCP_PROMETHEUS_URL=${baseUrl} PROM_MCP_PROMETHEUS_BACKEND_TYPE=victoriametrics`,
                queryExample:
                    `curl -sG '${baseUrl}/api/v1/query' ` +
                    `--data-urlencode 'query=up' --data-urlencode "time=$(date +%s)"`,
            },
        };
    }

    /**
     * 同步抓取目标（每次 dev 快照都会调；内部按 key + 2s 去重）。
     *
     * 探测成功过的端口永久保留（`known`）—— 实例卡住时 `/metrics` 会超时，
     * 这时把它踢出抓取列表等于“越卡越看不见”。
     */
    async syncTargets(inputs: readonly MetricsTargetInput[]): Promise<MetricsStatus> {
        const byPort = new Map<number, MetricsTargetInput>();
        for (const input of inputs) {
            if (!Number.isInteger(input.port) || input.port <= 0 || input.port > 65535) continue;
            if (!byPort.has(input.port)) byPort.set(input.port, input);
        }
        const key = [...byPort.values()]
            .map((target) => `${String(target.port)}:${target.name}`)
            .sort()
            .join("|");
        if (key === this.lastKey && Date.now() - this.lastSyncAt < 2000) return this.persistStatus(await this.status());
        if (this.syncInFlight !== null) return this.syncInFlight;

        this.syncInFlight = (async (): Promise<MetricsStatus> => {
            this.lastKey = key;
            this.lastSyncAt = Date.now();
            const entries = [...byPort.values()];
            const probes = await Promise.all(
                entries.map(async (target) => ({ target, result: await this.probe(target.port) })),
            );
            this.targets = probes.map(({ target, result }) => {
                if (result.ok) this.known.set(target.port, true);
                else if (this.known.get(target.port) !== true) this.known.set(target.port, false);
                return {
                    port: target.port,
                    name: target.name,
                    app: target.app ?? null,
                    launch: target.launch ?? null,
                    worktree: target.worktree ?? null,
                    diyHome: target.diyHome ?? null,
                    pid: target.pid ?? null,
                    available: result.ok,
                    error: result.error,
                };
            });
            await mkdir(this.rootDir, { recursive: true });
            const included = entries.filter((target) => this.known.get(target.port) === true);
            await writeFile(this.targetsFile, renderTargetsJson(included), "utf-8");
            await this.writeInstanceDashboards(included);
            return this.persistStatus(await this.status());
        })();

        try {
            return await this.syncInFlight;
        } finally {
            this.syncInFlight = null;
        }
    }

    async ensureBinary(): Promise<string> {
        if (this.binPathOverride !== undefined) {
            if (!existsSync(this.binPathOverride)) throw new Error(`找不到 VictoriaMetrics：${this.binPathOverride}`);
            return this.binPathOverride;
        }
        if (this.ensurePromise !== null) return this.ensurePromise;
        this.ensurePromise = this.ensureBinaryInner();
        try {
            return await this.ensurePromise;
        } finally {
            this.ensurePromise = null;
        }
    }

    private async ensureBinaryInner(): Promise<string> {
        if (existsSync(this.binPath) && (await this.version()) === VM_VERSION) return this.binPath;

        const asset = vmAssetName(process.platform, process.arch, VM_VERSION);
        const downloadDir = join(this.rootDir, "downloads");
        const archive = join(downloadDir, asset);
        await mkdir(downloadDir, { recursive: true });
        await mkdir(this.binDir, { recursive: true });

        if (!existsSync(archive)) {
            this.log(`[metrics] 下载 VictoriaMetrics ${VM_VERSION}（${asset}）…`);
            const res = await fetch(vmDownloadUrl(asset), { signal: AbortSignal.timeout(600_000) });
            if (!res.ok) throw new Error(`下载失败：HTTP ${String(res.status)} ${vmDownloadUrl(asset)}`);
            await writeFile(archive, Buffer.from(await res.arrayBuffer()));
        }

        const checksums = await fetch(vmChecksumUrl(asset), { signal: AbortSignal.timeout(30_000) });
        if (!checksums.ok) throw new Error(`下载 checksums 失败：HTTP ${String(checksums.status)}`);
        const expected = checksumOf(await checksums.text(), asset);
        if (expected === null) throw new Error(`checksums 里没有 ${asset}`);
        const actual = createHash("sha256")
            .update(await readFile(archive))
            .digest("hex");
        if (actual !== expected) throw new Error(`checksum 不匹配：${asset}（${actual} ≠ ${expected}）`);

        const tmp = await mkdtemp(join(tmpdir(), "diy-vm-"));
        try {
            await execFileAsync("tar", ["-xzf", archive, "-C", tmp], { timeout: 60_000 });
            const extracted = join(tmp, "victoria-metrics-prod");
            if (!existsSync(extracted)) throw new Error("压缩包里没有 victoria-metrics-prod");
            await copyFile(extracted, this.binPath);
            await chmod(this.binPath, 0o755);
        } finally {
            await rm(tmp, { recursive: true, force: true });
        }
        await writeFile(this.versionFile, VM_VERSION, "utf-8");
        this.log(`[metrics] VictoriaMetrics ${VM_VERSION} → ${this.binPath}`);
        return this.binPath;
    }

    /**
     * 启动 VM。
     *
     * `explicit` 区分两种调用方（这是「人工按停」能被尊重的前提）：
     *   · `true`  = 用户点了界面上的「启动」 —— 无条件拉起来，并清掉「按停」意图；
     *   · `false` = dev 启动时的自动拉起 —— 上次若被人手工停过就**不**违背他。
     */
    async start(options: { readonly explicit?: boolean } = {}): Promise<MetricsStatus> {
        if (options.explicit === true) {
            this.intent = "running";
            this.restarts = 0;
            await this.persistSupervisor();
        } else if (this.intent === "stopped") {
            this.log("[metrics] 上次是人工停止的，这次自动拉起跳过（需要时在监控页点启动）");
            return this.persistStatus(await this.status());
        }
        // 自动启动与用户点「启动」可能同时发生：只允许一个 start 在飞。
        if (this.startInFlight !== null) return this.startInFlight;
        this.startInFlight = this.startInner();
        try {
            return await this.startInFlight;
        } finally {
            this.startInFlight = null;
        }
    }

    private async startInner(): Promise<MetricsStatus> {
        const current = await this.status();
        if (current.running) return this.persistStatus(current);

        const bin = await this.ensureBinary();
        await mkdir(this.dataDir, { recursive: true });
        await mkdir(this.rootDir, { recursive: true });
        await writeFile(this.scrapeFile, renderScrapeConfig(this.targetsFile, this.scrapeInterval), "utf-8");
        if (!existsSync(this.targetsFile)) await writeFile(this.targetsFile, "[]\n", "utf-8");
        const hasDashboards = await this.syncDashboards();

        let port = await this.readPort();
        if (!(await portFree(port))) port = await findFreePort(this.port0);
        await writeFile(this.portFile, String(port), "utf-8");

        const args = [
            `-httpListenAddr=127.0.0.1:${String(port)}`,
            `-promscrape.config=${this.scrapeFile}`,
            `-storageDataPath=${this.dataDir}`,
            `-retentionPeriod=${this.retention}`,
            "-promscrape.fileSDCheckInterval=5s",
            // 缺省 30s 的 latencyOffset 会让“查现在”落到 30s 前、刚采到的点反而查不到；
            // 本机 dev 不需要等 scrape 延迟，设 0 让 agent / vmui 查 now 立刻有值。
            "-search.latencyOffset=0s",
        ];
        if (hasDashboards) args.push(`-vmui.customDashboardsPath=${this.dashboardsOutDir}`);
        this.log(`[metrics] 启动 VictoriaMetrics：${bin} ${args.join(" ")}`);
        const out = openSync(this.logFile, "a");
        let child: ChildProcess | undefined;
        try {
            child = spawn(bin, args, { detached: true, stdio: ["ignore", out, out] });
            child.unref();
        } finally {
            closeSync(out);
        }
        if (child === undefined || child.pid === undefined) throw new Error("VictoriaMetrics 没有拿到 pid");
        await writeFile(this.pidFile, String(child.pid), "utf-8");
        this.child = child;
        // 自愈：VM 挂掉时（OOM / 自己崩 / 被外部 kill）由 dev 拉起来，像 systemd 那样。
        // 只监听 exit，不看 error —— spawn 失败走下面的超时分支，同样记一次失败。
        child.on("exit", (code, signal) => this.onChildExit(code, signal));

        const baseUrl = `http://127.0.0.1:${String(port)}`;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            if (await this.healthy(baseUrl, 500)) {
                this.markStableLater();
                return this.persistStatus(await this.status());
            }
            await sleep(250);
        }
        try {
            process.kill(child.pid, "SIGTERM");
        } catch {
            /* 已退出 */
        }
        await rm(this.pidFile, { force: true });
        throw new Error(`VictoriaMetrics 15s 内没起来；日志：\n${await tailFile(this.logFile)}`);
    }

    // ── 自愈（账本 vm-supervise）────────────────────────────────────
    //
    // 为什么需要一个「意图」而不是只看进程在不在：**人工按停**和**意外崩溃**在进程层面
    // 长得一模一样（都不在了）。没有意图记录的话，用户点了停止，看护逻辑会在几秒后
    // 把它拉回来 —— 那比不自愈更糟（人按不住）。所以：
    //   · `intent = stopped` ⇒ 只有用户再点「启动」才拉起；
    //   · `intent = running` 但进程没了 ⇒ 意外，按退避重启。
    //
    // 退避：1s → 2s → 4s → … 上限 60s；连续失败 `MAX_AUTO_RESTARTS` 次后停手（等人工介入）。
    // 稳定运行 `STABLE_AFTER_MS` 后把计数归零，否则「跑了一整天崩一次也等 60s」。

    private async persistSupervisor(): Promise<void> {
        try {
            await mkdir(this.rootDir, { recursive: true });
            const state = {
                intent: this.intent,
                restarts: this.restarts,
                lastExit: this.lastExit,
                updatedAt: new Date().toISOString(),
            };
            await writeFile(this.supervisorFile, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
        } catch {
            /* 意图落盘失败不影响主流程（退化成「本次进程内记得」） */
        }
    }

    private async loadSupervisor(): Promise<void> {
        try {
            const raw = JSON.parse(await readFile(this.supervisorFile, "utf-8")) as {
                intent?: string;
                restarts?: number;
                lastExit?: { at: number; reason: string } | null;
            };
            if (raw.intent === "stopped" || raw.intent === "running") this.intent = raw.intent;
            if (typeof raw.restarts === "number") this.restarts = raw.restarts;
            this.lastExit = raw.lastExit ?? null;
        } catch {
            /* 没有 / 坏了：用缺省（intent=running, restarts=0） */
        }
    }

    /** 成功起来后计时：稳定 `STABLE_AFTER_MS` 才算「这一轮没白起」 */
    private markStableLater(): void {
        if (this.stableTimer !== undefined) clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
            this.restarts = 0;
            this.stableTimer = undefined;
            void this.persistSupervisor();
        }, STABLE_AFTER_MS);
        this.stableTimer.unref?.();
    }

    /** 子进程退出：手工停的不管，其余按退避重启 */
    private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
        this.child = undefined;
        if (this.stopping) return; // stop() 自己杀的那次
        if (this.intent === "stopped") {
            this.log("[metrics] VictoriaMetrics 已退出（人工按停，不重启）");
            return;
        }
        const reason = signal !== null ? `signal=${signal}` : `exit=${String(code)}`;
        this.lastExit = { at: Date.now(), reason };
        if (this.restartTimer !== undefined) return; // 已经在排了
        if (this.restarts >= MAX_AUTO_RESTARTS) {
            this.log(
                `[metrics] VictoriaMetrics 连续失败 ${String(this.restarts)} 次（最后：${reason}），` +
                    "已停止自动重启；在监控页点「启动」可手动重试",
            );
            void this.persistSupervisor();
            return;
        }
        this.restarts += 1;
        const delay = restartDelayMs(this.restarts);
        this.log(
            `[metrics] VictoriaMetrics 意外退出（${reason}），${String(Math.round(delay / 1000))}s 后第 ` +
                `${String(this.restarts)} 次自动重启`,
        );
        void this.persistSupervisor();
        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            // 用**非** explicit 的 start：explicit 会清空 restarts（那是用户点启动的语义），
            // 自愈路径清空它 = 退避永远停在 1s、MAX_AUTO_RESTARTS 永远到不了（实测踩过）。
            this.start()
                .then(() => this.log("[metrics] 已自动拉起"))
                .catch((error: unknown) => {
                    // 启动失败也要继续退避（下一次 onChildExit 不会来，因为没起来）
                    const message = error instanceof Error ? error.message : String(error);
                    this.lastExit = { at: Date.now(), reason: `启动失败: ${message}` };
                    this.onChildExit(null, null);
                });
        }, delay);
        this.restartTimer.unref?.();
    }

    async stop(): Promise<MetricsStatus> {
        // 先落「人工按停」再动进程：顺序反了的话，SIGTERM 引发的 exit 会先跑自愈逻辑
        // —— 用户刚点停止，VM 又被拉起来，且是 1s 后，看起来像「停止按钮不生效」。
        this.intent = "stopped";
        this.stopping = true;
        if (this.restartTimer !== undefined) {
            clearTimeout(this.restartTimer);
            this.restartTimer = undefined;
        }
        if (this.stableTimer !== undefined) {
            clearTimeout(this.stableTimer);
            this.stableTimer = undefined;
        }
        await this.persistSupervisor();
        const pid = await this.readPid();
        if (pid === null || !isPidAlive(pid)) {
            await rm(this.pidFile, { force: true });
            this.stopping = false;
            return this.persistStatus(await this.status());
        }
        try {
            process.kill(pid, "SIGTERM");
        } catch {
            /* 已经退出 */
        }
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
            if (!isPidAlive(pid)) break;
            await sleep(200);
        }
        if (isPidAlive(pid)) {
            try {
                process.kill(pid, "SIGKILL");
            } catch {
                /* 已经退出 */
            }
        }
        await rm(this.pidFile, { force: true });
        this.stopping = false;
        this.log(`[metrics] 已停止 VictoriaMetrics（pid ${String(pid)}，不会自动拉起）`);
        return this.persistStatus(await this.status());
    }

    /**
     * 自绘观测页的 panel 清单：读 `dashboardsDir/diy2-overview.json`，按抓取目标过滤（传 port 时）。
     * （vmui 的预定义 dashboard 高度写死 500px、无布局编辑器，所以 dev-ui 自己画。）
     */
    async overviewPanels(port?: number): Promise<MetricsPanels> {
        if (this.dashboardsDir === undefined) return { title: "", panels: [] };
        try {
            const doc = JSON.parse(await readFile(join(this.dashboardsDir, "diy2-overview.json"), "utf-8")) as {
                title?: string;
                rows?: { panels?: { title?: string; expr?: string[] }[] }[];
            };
            const target = port === undefined ? undefined : this.targets.find((item) => item.port === port);
            const matcher = target === undefined ? "" : dashboardMatcherOf(target);
            const panels = (doc.rows ?? []).flatMap((row) => row.panels ?? []).map((panel) => ({
                title: panel.title ?? "",
                exprs: (panel.expr ?? []).map((expr) => filterDashboardExpr(expr, matcher)),
            }));
            return { title: doc.title ?? "", panels };
        } catch {
            return { title: "", panels: [] };
        }
    }

    /** 查 PromQL（即时或区间）；即时查询永远带 `time` —— VM 不传 time 会返回空 */
    async query(input: MetricsQueryInput): Promise<unknown> {
        const port = await this.readPort();
        const base = `http://127.0.0.1:${String(port)}`;
        const params = new URLSearchParams({ query: input.expr });
        let path = "/api/v1/query";
        if (input.start !== undefined && input.end !== undefined) {
            path = "/api/v1/query_range";
            params.set("start", String(input.start));
            params.set("end", String(input.end));
            params.set("step", input.step ?? "15s");
        } else {
            params.set("time", String(input.time ?? Math.floor(Date.now() / 1000)));
        }
        const res = await fetch(`${base}${path}?${params.toString()}`, {
            signal: AbortSignal.timeout(20_000),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`查询失败：HTTP ${String(res.status)} ${text.slice(0, 500)}`);
        return JSON.parse(text) as unknown;
    }
}
