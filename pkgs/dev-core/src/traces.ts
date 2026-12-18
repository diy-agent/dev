// traces.ts —— 本机调用链库（Jaeger v2 单机）的生命周期 + 存储 + UI。
//
// 与 metrics.ts 同一个骨架（pinned 二进制 + 自动下载校验 + 启停 + 自愈 + status.json），
// 差别只在「它是 push 不是 pull」：diy2 把 span 推给它（OTLP），不需要抓取目标列表。
//
// **为什么用 Jaeger v2 而不是 Tempo**（2026-12-01 实测/比对）：
//   · Jaeger v2 单二进制，自带 UI + OTLP 接收 + badger（嵌入式 KV，**不是**独立数据库服务，
//     就是一个目录），一条 `--config` 起完整后端；
//   · Tempo 的 UI 要靠 Grafana（第二个进程 + 一套配置），对「本机 dev 工具」过重。
//
// 边界（与 MetricsManager 同款）：
//   · pinned 版本，升级要有人改 JAEGER_VERSION；
//   · 下载失败 / 起不来都只回结构化错误，**绝不把 dev 主进程带崩**；
//   · 数据落在本仓 `build/traces/`（.gitignore 收；换 worktree 不串数据）；
//   · 只绑 127.0.0.1（OTLP 接收端也是）—— 这是本机工具，不是对外服务。
//
// 它和 diy2 自己的 `<home>/log/trace/*.jsonl` 是**两份数据**：jsonl 是自包含主账（grep 用），
// Jaeger 是给人看的瀑布图 / 检索。两者由同一条 span 流双写，不是替代关系。

import { execFile } from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { isPidAlive } from "./instances.js";
import type { TracesStatus } from "./shared.js";

const execFileAsync = promisify(execFile);

/** pinned 版本：升级要有人改这里，不允许「悄悄跟最新」 */
export const JAEGER_VERSION = "v2.23.0";

/** 自愈：连续自动重启上限（超过就等人工，避免狂拉一个起不来的进程） */
const MAX_AUTO_RESTARTS = 5;
/** 自愈：稳定运行多久后把重启计数归零 */
const STABLE_AFTER_MS = 60_000;

/** 缺省端口（被占用会自动顺延并记在 ports.json） */
const DEFAULT_UI_PORT = 16686;
const DEFAULT_OTLP_GRPC_PORT = 4317;
const DEFAULT_OTLP_HTTP_PORT = 4318;
const DEFAULT_ADMIN_PORT = 14269;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 第 n 次自动重启前等多久：1s → 2s → 4s → … 上限 60s */
export function tracesRestartDelayMs(restarts: number): number {
    const n = Math.max(1, restarts);
    return Math.min(1000 * 2 ** (n - 1), 60_000);
}

/** 平台 → Jaeger release 资产名（版本号在文件名里**不带 v**） */
export function jaegerAssetName(platform: NodeJS.Platform, arch: string, version = JAEGER_VERSION): string {
    const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
    if (os === null) throw new Error(`Jaeger 没有 ${platform} 的发布包（只支持 darwin / linux）`);
    const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
    if (cpu === null) throw new Error(`Jaeger 没有 ${arch} 架构的发布包（只支持 x64 / arm64）`);
    return `jaeger-${version.replace(/^v/, "")}-${os}-${cpu}.tar.gz`;
}

export function jaegerDownloadUrl(asset: string, version = JAEGER_VERSION): string {
    return `https://github.com/jaegertracing/jaeger/releases/download/${version}/${asset}`;
}

/** 校验文件与资产同名（`<asset>.sha256sum.txt`），内容是**解包后文件**的哈希 */
export function jaegerChecksumUrl(asset: string, version = JAEGER_VERSION): string {
    return `${jaegerDownloadUrl(asset, version)}.sha256sum.txt`;
}

/**
 * 从 `sha256sum` 文本里取某个文件的哈希。
 *
 * 格式（实测 v2.23.0）：`<hash> *<压缩包内路径>`，如
 * `7041cde0… *jaeger-2.23.0-darwin-amd64/jaeger`
 * ——注意校验的是**解包后**的二进制，不是 tar.gz 本身。
 *
 * 名字带 `jaeger` 前缀：`metrics.ts` 已导出同名 `checksumOf`（它解析的是 VM 的
 * `_checksums.txt` 格式），两个都从 dev-core 的 index 再导出会撞名。
 */
export function jaegerChecksumOf(text: string, fileName: string): string | null {
    for (const line of text.split(/\r?\n/)) {
        const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
        if (match === null) continue;
        const [, hash, path] = match;
        if (path === fileName || path?.endsWith(`/${fileName}`) === true) return hash?.toLowerCase() ?? null;
    }
    return null;
}

/** 生成 Jaeger v2 的配置（唯一真源在这里：端口 / 存储 / ttl 都在这一份 YAML 里） */
export function renderJaegerConfig(input: {
    uiPort: number;
    otlpGrpcPort: number;
    otlpHttpPort: number;
    adminPort: number;
    badgerDir: string;
    /** span 保留时长（badger ttl），缺省 48h */
    ttl?: string;
}): string {
    const ttl = input.ttl ?? "48h";
    return `# 由 dev 的 TracesManager 生成（改这里没用：下次启动会被覆盖）
# 端口 / 存储路径都来自 build/traces/ports.json
service:
  extensions: [jaeger_storage, jaeger_query, healthcheckv2]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [jaeger_storage_exporter]
  telemetry:
    logs:
      level: warn
    # Jaeger 自己的指标缺省去抢 8888（Prometheus exporter）—— 本机常被别的进程占，
    # 一旦被占 Jaeger 直接起不来（实测：bind: address already in use → exit 1）。
    # dev 这个后端不需要自己的指标（要看的是应用的 span），直接关掉。
    metrics:
      level: none

extensions:
  healthcheckv2:
    use_v2: true
    http:
      endpoint: 127.0.0.1:${String(input.adminPort)}

  jaeger_query:
    storage:
      traces: store
    http:
      endpoint: 127.0.0.1:${String(input.uiPort)}

  jaeger_storage:
    backends:
      store:
        badger:
          directories:
            keys: "${join(input.badgerDir, "keys")}"
            values: "${join(input.badgerDir, "values")}"
          ephemeral: false
          ttl:
            spans: ${ttl}

receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 127.0.0.1:${String(input.otlpGrpcPort)}
      http:
        endpoint: 127.0.0.1:${String(input.otlpHttpPort)}

processors:
  batch:

exporters:
  jaeger_storage_exporter:
    trace_storage: store
`;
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
    for (let port = start; port < start + 30; port += 1) {
        if (await portFree(port)) return port;
    }
    throw new Error(`从 ${String(start)} 起找 30 个端口都被占用`);
}

async function tailFile(file: string, lines = 12): Promise<string> {
    try {
        const text = await readFile(file, "utf-8");
        return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
    } catch {
        return "";
    }
}

interface Ports {
    readonly ui: number;
    readonly otlpGrpc: number;
    readonly otlpHttp: number;
    readonly admin: number;
}

const DEFAULT_PORTS: Ports = {
    ui: DEFAULT_UI_PORT,
    otlpGrpc: DEFAULT_OTLP_GRPC_PORT,
    otlpHttp: DEFAULT_OTLP_HTTP_PORT,
    admin: DEFAULT_ADMIN_PORT,
};

/**
 * 同步读「Jaeger 正在跑时的 OTLP HTTP 地址」—— 给 launchEnv 用。
 *
 * 为什么同步读文件而不是问 TracesManager：`DevRunner.start()` 是同步方法（spawn 就在里面），
 * 改成 async 会波及调用方；而这里只需要两个小文件（pid + ports），同步读代价可忽略。
 * 判据与 status() 一致：pid 活着 **且** ports.json 在 —— 不看健康检查（起进程的那几秒里
 * 也该把端点给出去，实例晚点推 span 而已）。
 */
export function readOtlpEndpointSync(rootDir: string): string | null {
    try {
        const pidText = readFileSync(join(rootDir, "jaeger.pid"), "utf-8").trim();
        const pid = Number(pidText);
        if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return null;
        const ports = JSON.parse(readFileSync(join(rootDir, "ports.json"), "utf-8")) as { otlpHttp?: unknown };
        const port = typeof ports.otlpHttp === "number" ? ports.otlpHttp : DEFAULT_OTLP_HTTP_PORT;
        return `http://127.0.0.1:${String(port)}`;
    } catch {
        return null;
    }
}

export interface TracesManagerOptions {
    /** 本仓 `build/traces`（bin / data / config / 日志都在这下面） */
    readonly rootDir: string;
    /** 覆盖二进制路径（测试 / 已有安装） */
    readonly binPath?: string;
    /** span 保留时长（badger ttl，缺省 48h） */
    readonly ttl?: string;
    /** OTLP HTTP 端口（缺省 4318；被占则顺延） */
    readonly otlpHttpPort?: number;
    readonly log?: (line: string) => void;
}

/**
 * 本机调用链库（Jaeger v2）的生命周期管理。
 *
 * 与 MetricsManager 的对应关系：`start` / `stop` / `status` / 自愈 / `status.json` 一模一样，
 * 少的只有 `syncTargets`（trace 是 push，没有抓取目标）。
 */
export class TracesManager {
    private readonly rootDir: string;
    private readonly binPathOverride: string | undefined;
    private readonly ttl: string;
    private readonly preferredOtlpHttpPort: number;
    private readonly log: (line: string) => void;

    private supervisorLoaded = false;
    private ensurePromise: Promise<string> | null = null;
    private startInFlight: Promise<TracesStatus> | null = null;
    private child: ChildProcess | undefined;
    private stopping = false;
    private restarts = 0;
    private lastExit: { at: number; reason: string } | null = null;
    private intent: "running" | "stopped" = "running";
    private restartTimer: NodeJS.Timeout | undefined;
    private stableTimer: NodeJS.Timeout | undefined;

    constructor(options: TracesManagerOptions) {
        this.rootDir = options.rootDir;
        this.binPathOverride = options.binPath;
        this.ttl = options.ttl ?? "48h";
        this.preferredOtlpHttpPort = options.otlpHttpPort ?? DEFAULT_OTLP_HTTP_PORT;
        this.log = options.log ?? ((line) => console.log(line));
        this.supervisorLoaded = false;
    }

    private get binDir(): string {
        return join(this.rootDir, "bin");
    }

    private get binPath(): string {
        return this.binPathOverride ?? join(this.binDir, "jaeger");
    }

    private get versionFile(): string {
        return `${this.binPath}.version`;
    }

    private get dataDir(): string {
        return join(this.rootDir, "data");
    }

    private get configFile(): string {
        return join(this.rootDir, "config.yaml");
    }

    private get logFile(): string {
        return join(this.rootDir, "jaeger.log");
    }

    private get pidFile(): string {
        return join(this.rootDir, "jaeger.pid");
    }

    private get portsFile(): string {
        return join(this.rootDir, "ports.json");
    }

    private get supervisorFile(): string {
        return join(this.rootDir, "supervisor.json");
    }

    private async readPid(): Promise<number | null> {
        try {
            const pid = Number((await readFile(this.pidFile, "utf-8")).trim());
            return Number.isInteger(pid) && pid > 0 ? pid : null;
        } catch {
            return null;
        }
    }

    private async readPorts(): Promise<Ports> {
        try {
            const raw = JSON.parse(await readFile(this.portsFile, "utf-8")) as Partial<Ports>;
            return {
                ui: typeof raw.ui === "number" ? raw.ui : DEFAULT_PORTS.ui,
                otlpGrpc: typeof raw.otlpGrpc === "number" ? raw.otlpGrpc : DEFAULT_PORTS.otlpGrpc,
                otlpHttp: typeof raw.otlpHttp === "number" ? raw.otlpHttp : DEFAULT_PORTS.otlpHttp,
                admin: typeof raw.admin === "number" ? raw.admin : DEFAULT_PORTS.admin,
            };
        } catch {
            return { ...DEFAULT_PORTS, otlpHttp: this.preferredOtlpHttpPort };
        }
    }

    private async version(): Promise<string | null> {
        try {
            return (await readFile(this.versionFile, "utf-8")).trim() || null;
        } catch {
            return null;
        }
    }

    /** 健康判据：healthcheckv2 的 `/status`（比 UI 首屏可靠 —— 它不依赖静态资源） */
    private async healthy(port: number, timeoutMs = 800): Promise<boolean> {
        try {
            const res = await fetch(`http://127.0.0.1:${String(port)}/status`, {
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!res.ok) return false;
            const body = (await res.json()) as { healthy?: boolean };
            return body.healthy !== false;
        } catch {
            return false;
        }
    }

    private async persistStatus(status: TracesStatus): Promise<TracesStatus> {
        try {
            await mkdir(this.rootDir, { recursive: true });
            await writeFile(join(this.rootDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`, "utf-8");
        } catch {
            /* 状态落盘失败不影响主流程 */
        }
        return status;
    }

    async status(): Promise<TracesStatus> {
        if (!this.supervisorLoaded) {
            this.supervisorLoaded = true;
            await this.loadSupervisor();
        }
        const pid = await this.readPid();
        const alive = pid !== null && isPidAlive(pid);
        const ports = await this.readPorts();
        const up = alive && (await this.healthy(ports.admin));
        const version = await this.version();
        const baseUrl = `http://127.0.0.1:${String(ports.ui)}`;
        let error: string | null = null;
        if (alive && !up) error = "进程在，但 /status 不通（可能正在启动 / 卡住）";
        if (!alive && pid !== null) error = "pid 文件还在，但进程已经退出";
        return {
            running: up,
            pid: alive ? pid : null,
            version,
            uiUrl: `${baseUrl}/search`,
            apiUrl: `${baseUrl}/api`,
            otlpGrpcUrl: `http://127.0.0.1:${String(ports.otlpGrpc)}`,
            otlpHttpUrl: `http://127.0.0.1:${String(ports.otlpHttp)}`,
            dataDir: this.dataDir,
            configFile: this.configFile,
            logFile: this.logFile,
            error,
            supervise: {
                intent: this.intent,
                restarts: this.restarts,
                lastExit: this.lastExit,
                maxAutoRestarts: MAX_AUTO_RESTARTS,
            },
            agent: {
                uiUrl: `${baseUrl}/search`,
                otlpHttpUrl: `http://127.0.0.1:${String(ports.otlpHttp)}`,
                curlExample: `curl -s '${baseUrl}/api/v3/services'`,
            },
        };
    }

    /** Jaeger 里已有过数据（过）的 service 名（「没数据」时先看这个列表里有没有 `diy2-*`） */
    async services(): Promise<{ services: string[]; error?: string }> {
        const current = await this.status();
        if (!current.running) return { services: [], error: "Jaeger 没在跑" };
        try {
            const res = await fetch(`${current.apiUrl}/v3/services`, { signal: AbortSignal.timeout(1500) });
            if (!res.ok) return { services: [], error: `GET /api/v3/services ${String(res.status)}` };
            const body = (await res.json()) as { services?: unknown };
            const services = Array.isArray(body.services)
                ? body.services.filter((x): x is string => typeof x === "string").sort()
                : [];
            return { services };
        } catch (e: unknown) {
            return { services: [], error: e instanceof Error ? e.message : String(e) };
        }
    }

    /** 给 launchEnv 用：拿到当前 OTLP HTTP 地址（没起来 = null，调用方不该注入） */
    async otlpEndpointIfRunning(): Promise<string | null> {
        const status = await this.status();
        return status.running ? status.otlpHttpUrl : null;
    }

    async ensureBinary(): Promise<string> {
        if (this.binPathOverride !== undefined) {
            if (!existsSync(this.binPathOverride)) throw new Error(`找不到 Jaeger：${this.binPathOverride}`);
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
        if (existsSync(this.binPath) && (await this.version()) === JAEGER_VERSION) return this.binPath;

        const asset = jaegerAssetName(process.platform, process.arch, JAEGER_VERSION);
        const downloadDir = join(this.rootDir, "downloads");
        const archive = join(downloadDir, asset);
        await mkdir(downloadDir, { recursive: true });
        await mkdir(this.binDir, { recursive: true });

        if (!existsSync(archive)) {
            // 68MB，走 GitHub release：慢是常态，超时给足（10 分钟）
            this.log(`[traces] 下载 Jaeger ${JAEGER_VERSION}（${asset}，约 68MB）…`);
            const res = await fetch(jaegerDownloadUrl(asset), { signal: AbortSignal.timeout(600_000) });
            if (!res.ok) throw new Error(`下载失败：HTTP ${String(res.status)} ${jaegerDownloadUrl(asset)}`);
            await writeFile(archive, Buffer.from(await res.arrayBuffer()));
        }

        const tmp = await mkdtemp(join(tmpdir(), "diy-jaeger-"));
        try {
            await execFileAsync("tar", ["-xzf", archive, "-C", tmp], { timeout: 120_000 });
            const dirName = asset.replace(/\.tar\.gz$/, "");
            const extracted = join(tmp, dirName, "jaeger");
            if (!existsSync(extracted)) throw new Error(`压缩包里没有 ${dirName}/jaeger`);

            // 校验**解包后的二进制**（Jaeger 的 sha256sum.txt 记的是这个，不是 tar.gz）
            const checksums = await fetch(jaegerChecksumUrl(asset), { signal: AbortSignal.timeout(30_000) });
            if (!checksums.ok) throw new Error(`下载 checksums 失败：HTTP ${String(checksums.status)}`);
            const expected = jaegerChecksumOf(await checksums.text(), "jaeger");
            if (expected === null) throw new Error(`checksums 里没有 jaeger（${asset}）`);
            const actual = createHash("sha256")
                .update(await readFile(extracted))
                .digest("hex");
            if (actual !== expected) throw new Error(`checksum 不匹配：jaeger（${actual} ≠ ${expected}）`);

            await copyFile(extracted, this.binPath);
            await chmod(this.binPath, 0o755);
        } finally {
            await rm(tmp, { recursive: true, force: true });
        }
        await writeFile(this.versionFile, JAEGER_VERSION, "utf-8");
        this.log(`[traces] Jaeger ${JAEGER_VERSION} → ${this.binPath}`);
        return this.binPath;
    }

    /**
     * 启动 Jaeger。
     *
     * `explicit`：`true` = 用户点了界面上的「启动」（清掉人工按停意图）；`false` = dev 自动拉起
     * （上次人工停过就不违背）。
     */
    async start(options: { readonly explicit?: boolean } = {}): Promise<TracesStatus> {
        if (options.explicit === true) {
            this.intent = "running";
            this.restarts = 0;
            await this.persistSupervisor();
        } else if (this.intent === "stopped") {
            this.log("[traces] 上次是人工停止的，这次自动拉起跳过（需要时在监控页点启动）");
            return this.persistStatus(await this.status());
        }
        if (this.startInFlight !== null) return this.startInFlight;
        this.startInFlight = this.startInner();
        try {
            return await this.startInFlight;
        } finally {
            this.startInFlight = null;
        }
    }

    private async startInner(): Promise<TracesStatus> {
        const current = await this.status();
        if (current.running) return this.persistStatus(current);

        const bin = await this.ensureBinary();
        await mkdir(this.rootDir, { recursive: true });
        const previous = await this.readPorts();
        const ports: Ports = {
            ui: (await portFree(previous.ui)) ? previous.ui : await findFreePort(DEFAULT_UI_PORT),
            otlpGrpc: (await portFree(previous.otlpGrpc)) ? previous.otlpGrpc : await findFreePort(DEFAULT_OTLP_GRPC_PORT),
            otlpHttp: (await portFree(previous.otlpHttp))
                ? previous.otlpHttp
                : await findFreePort(this.preferredOtlpHttpPort),
            admin: (await portFree(previous.admin)) ? previous.admin : await findFreePort(DEFAULT_ADMIN_PORT),
        };
        await writeFile(this.portsFile, `${JSON.stringify(ports, null, 2)}\n`, "utf-8");
        await mkdir(join(this.dataDir, "badger"), { recursive: true });
        await writeFile(
            this.configFile,
            renderJaegerConfig({
                uiPort: ports.ui,
                otlpGrpcPort: ports.otlpGrpc,
                otlpHttpPort: ports.otlpHttp,
                adminPort: ports.admin,
                badgerDir: join(this.dataDir, "badger"),
                ttl: this.ttl,
            }),
            "utf-8",
        );

        this.log(`[traces] 启动 Jaeger：${bin} --config ${this.configFile}`);
        const out = openSync(this.logFile, "a");
        let child: ChildProcess | undefined;
        try {
            child = spawn(bin, ["--config", this.configFile], { detached: true, stdio: ["ignore", out, out] });
            child.unref();
        } finally {
            closeSync(out);
        }
        if (child === undefined || child.pid === undefined) throw new Error("Jaeger 没有拿到 pid");
        await writeFile(this.pidFile, String(child.pid), "utf-8");
        this.child = child;
        child.on("exit", (code, signal) => this.onChildExit(code, signal));

        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
            if (await this.healthy(ports.admin, 500)) {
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
        throw new Error(`Jaeger 30s 内没起来；日志：\n${await tailFile(this.logFile)}`);
    }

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
            /* 意图落盘失败不影响主流程 */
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
            /* 没有 / 坏了：用缺省 */
        }
    }

    private markStableLater(): void {
        if (this.stableTimer !== undefined) clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
            this.restarts = 0;
            this.stableTimer = undefined;
            void this.persistSupervisor();
        }, STABLE_AFTER_MS);
        this.stableTimer.unref?.();
    }

    private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
        this.child = undefined;
        if (this.stopping) return;
        if (this.intent === "stopped") {
            this.log("[traces] Jaeger 已退出（人工按停，不重启）");
            return;
        }
        const reason = signal !== null ? `signal=${signal}` : `exit=${String(code)}`;
        this.lastExit = { at: Date.now(), reason };
        if (this.restartTimer !== undefined) return;
        if (this.restarts >= MAX_AUTO_RESTARTS) {
            this.log(
                `[traces] Jaeger 连续失败 ${String(this.restarts)} 次（最后：${reason}），` +
                    "已停止自动重启；在监控页点「启动」可手动重试",
            );
            void this.persistSupervisor();
            return;
        }
        this.restarts += 1;
        const delay = tracesRestartDelayMs(this.restarts);
        this.log(
            `[traces] Jaeger 意外退出（${reason}），${String(Math.round(delay / 1000))}s 后第 ` +
                `${String(this.restarts)} 次自动重启`,
        );
        void this.persistSupervisor();
        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            // 用**非** explicit 的 start：explicit 会清 restarts（那是用户点启动的语义）
            this.start()
                .then(() => this.log("[traces] 已自动拉起"))
                .catch((error: unknown) => {
                    const message = error instanceof Error ? error.message : String(error);
                    this.lastExit = { at: Date.now(), reason: `启动失败: ${message}` };
                    this.onChildExit(null, null);
                });
        }, delay);
        this.restartTimer.unref?.();
    }

    async stop(): Promise<TracesStatus> {
        // 先落「人工按停」再动进程（顺序反了会让 SIGTERM 触发的 exit 先跑自愈）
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
            /* 已退出 */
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
                /* 已退出 */
            }
        }
        await rm(this.pidFile, { force: true });
        this.stopping = false;
        this.log(`[traces] 已停止 Jaeger（pid ${String(pid)}，不会自动拉起）`);
        return this.persistStatus(await this.status());
    }
}
