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

import type { DevSnapshot, MetricsStatus, MetricsTarget, MetricsTargetInput } from "./shared.js";
import { isPidAlive, type InstanceRecordLite } from "./instances.js";

const execFileAsync = promisify(execFile);

/** pinned 版本：升级要有人改这里，不允许“悄悄跟最新” */
export const VM_VERSION = "v1.157.0";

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

export interface MetricsQueryInput {
    readonly expr: string;
    /** 不传 start/end = 即时查询 */
    readonly start?: string | number;
    readonly end?: string | number;
    readonly step?: string;
    readonly time?: string | number;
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

    private ensurePromise: Promise<string> | null = null;
    private startInFlight: Promise<MetricsStatus> | null = null;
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

    async start(): Promise<MetricsStatus> {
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

        const baseUrl = `http://127.0.0.1:${String(port)}`;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            if (await this.healthy(baseUrl, 500)) return this.persistStatus(await this.status());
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

    async stop(): Promise<MetricsStatus> {
        const pid = await this.readPid();
        if (pid === null || !isPidAlive(pid)) {
            await rm(this.pidFile, { force: true });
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
        this.log(`[metrics] 已停止 VictoriaMetrics（pid ${String(pid)}）`);
        return this.persistStatus(await this.status());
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
