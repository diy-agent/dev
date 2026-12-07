// actions.ts — 启停 / 唤出 / 打开 / 跑命令的真正执行层。
//
// 三条边界：
//   · **启动不聚焦**：子进程带 `DIY_NO_FOCUS=1`（外壳据此 showInactive），并且独立进程组
//     （`detached`）—— 关闭时整组 SIGTERM，不留 vite / tsx 孤儿。
//   · **只认白名单命令**：构建组固定为 build/check/test/sync/build-pkgs/clean，拒绝任意命令。
//   · **输出进内存 + 文件**：UI 只读尾部；完事后日志还在 `<数据根>/log/dev/` 里可查。

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, createWriteStream, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandSession, LaunchSpec } from "./shared.js";
import type { InstanceRecordLite } from "./instances.js";

/** 跑命令时可继承、但**会误导子进程**的变量：全部剔除（数据根 / 变体 / launch 由这一层决定） */
const STRIPPED_ENV = ["DIY_HOME", "DIY_ENV", "DIY_VARIANT", "DIY_LAUNCH", "DIY_CLI"] as const;

/** OTel 相关变量：注入 Jaeger 地址时要先清掉这些，否则两条出口各说各话 */
const OTEL_ENV = [
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
    "OTEL_SERVICE_NAME",
    "OTEL_RESOURCE_ATTRIBUTES",
    "OTEL_TRACES_SAMPLER_ARG",
] as const;

/**
 * 「用户显式指定了外部后端」的判据：给了**非本机**的 OTLP 端点。
 *
 * 为什么按「是不是 loopback」分，而不是「继承没继承」：两件事都要顾。
 *
 *   · **本机地址**（`127.0.0.1` / `localhost` / `::1`）照旧清掉 —— 那是外层 shell 里
 *     试本机 collector 的一次实验，而 dev 自己就管着本机采集端（Jaeger），
 *     继承进来只会造成「两条出口各说各话」；
 *   · **非本机地址**（Langfuse / Logfire / 自建远端）一律保留 —— 那是数据要**离开本机**，
 *     人对 span 去向的明确表达。被本机 Jaeger 静默盖掉的结果是：一切看起来都正常，
 *     就是云后台上永远没数据（实测：`LANGFUSE_*` 全在 bashrc 里，dev 起的实例一条也不推）。
 *
 * 认证头（`…_HEADERS`）不参与判断，只跟着端点走：
 *   · 保留外部后端时**连头一起搬**（云后端没头就是 401）；
 *   · 注入本机 Jaeger 时**连头一起清** —— 只清端点、留下 `Authorization`，
 *     等于把云端凭证发给本机 Jaeger，那是最难被发现的一种泄露。
 */
const USER_OTEL_ENV = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] as const;
const USER_OTEL_HEADER_ENV = ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS"] as const;

/** 这个端点是不是指向本机（127.0.0.1 / localhost / ::1 / 0.0.0.0） */
function isLoopbackEndpoint(raw: string): boolean {
    try {
        const host = new URL(raw).hostname.replace(/^\[|\]$/g, "").toLowerCase();
        return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
    } catch {
        // 解不成 URL 就不猜：当成外部后端（宁可让人的配置生效，也不要静默丢掉）
        return false;
    }
}

/** 用户显式给的**外部** OTLP 端点（本机地址不算） */
function userOtlpEndpointOf(base: NodeJS.ProcessEnv): string | undefined {
    for (const key of USER_OTEL_ENV) {
        const value = base[key]?.trim();
        if (value !== undefined && value !== "" && !isLoopbackEndpoint(value)) return value;
    }
    return undefined;
}

/**
 * 子进程环境：剔除继承的数据根类变量，再叠这条 launch 的（`DIY_INSTANCE_REGISTRY` 保留 = 测试隔离）。
 *
 * `otel`：Jaeger 跑着时传它的 OTLP HTTP 地址 —— 实例的 span 就推到本机调用链库里。
 * **没给就不设**（进程里不出现这些键，行为与没装 Jaeger 时完全一致）。
 *
 * **外层 shell 给了外部后端（Langfuse / Logfire / 自建远端）时不注入 Jaeger**：
 * 那是人明确表达了「span 要出本机」，被本机采集端静默盖掉会让人以为后端挂了
 * （实测场景：`LANGFUSE_*` 都在 bashrc 里，一切正常，就是 Langfuse 上永远没数据）。
 * 要回到本机 Jaeger，把那个端点从 shell 里去掉即可 —— 不是加开关，是「谁显式说了算谁」。
 * 本机地址（loopback）仍按旧行为清掉，见 `USER_OTEL_ENV` 的注释。
 */
export function launchEnv(
    launch: LaunchSpec,
    base: NodeJS.ProcessEnv = process.env,
    home?: string,
    otel?: { readonly endpoint: string; readonly serviceName?: string },
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...base };
    for (const key of STRIPPED_ENV) delete env[key];
    for (const key of OTEL_ENV) delete env[key];
    env["DIY_ENV"] = "development";
    env["DIY_NO_FOCUS"] = "1";
    // app.yaml 的 `home` 是**声明**，不是注释：声明的数据根必须真的生效，
    // 否则同一个 app 的多条 launch 会各自按缺省根跑，UI 显示与实际分叉（单实例锁也拦不住）
    if (home !== undefined && home !== "") env["DIY_HOME"] = home;
    // 注册表靠它把运行时对回 app.yaml 的那一条（匹配键之一）
    env["DIY_LAUNCH"] = launch.id;
    if (otel === undefined) return { ...env, ...launch.env };
    /** 人指定了外部后端 ⇒ 照旧搬过去（含认证头），不拿本机 Jaeger 覆盖 */
    const external = userOtlpEndpointOf(base);
    if (external !== undefined) {
        // 把用户给的整套 OTEL 配置搬回来（上面刚被清掉）：去哪个后端、带什么凭证、
        // 服务名与资源属性都是同一件事 —— 只搬端点不搬其余，云后台上就分不清是谁。
        for (const key of OTEL_ENV) {
            const value = base[key];
            if (value !== undefined && value.trim() !== "") env[key] = value;
        }
        // 服务名没给就补一个：云后台上按服务筛时能分清是哪个 worktree / 哪条入口
        if ((base["OTEL_SERVICE_NAME"] ?? "").trim() === "") env["OTEL_SERVICE_NAME"] = `diy2-${launch.id}`;
        return { ...env, ...launch.env };
    }
    env["OTEL_EXPORTER_OTLP_ENDPOINT"] = otel.endpoint;
    // 服务名带 launch + 实例名：Jaeger 里按服务筛就能分清是哪一个 worktree / 哪条入口
    env["OTEL_SERVICE_NAME"] = otel.serviceName ?? `diy2-${launch.id}`;
    return { ...env, ...launch.env };
}

/**
 * 「Jaeger 跑着时的 OTLP 端点」提供者：由装配层（apps/dev/main.ts）在启动时装进来。
 *
 * 为什么要一个模块级可设项：`DevRunner.start()` 是**同步**的（spawn 就在里面），
 * 不能 await TracesManager；而 DevRunner 自己又不该知道 dev 的 build/ 目录在哪。
 * 不装（单测 / CLI 场景）⇒ 不注入任何 OTEL_*，行为与没有 Jaeger 时一致。
 */
let otelEndpointProvider: (() => string | null) | undefined;

export function setOtelEndpointProvider(provider: (() => string | null) | undefined): void {
    otelEndpointProvider = provider;
}

/** 当前该注入的 OTLP 端点（没有 = null） */
function otelEndpoint(): string | null {
    try {
        return otelEndpointProvider?.() ?? null;
    } catch {
        return null;
    }
}

/** 去掉 ANSI 转义（sha.sh 的彩色输出进 UI 会变成乱码方块） */
export function stripAnsi(text: string): string {
    // oxlint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** 日志目录：dev app 自己的数据根下 `log/dev/` */
export function devLogDir(env: NodeJS.ProcessEnv = process.env): string {
    const home = env["DIY_HOME"];
    return join(home !== undefined && home !== "" ? home : join(tmpdir(), "diy-dev"), "log", "dev");
}

/** pid 的内存占用（字节）；取不到 = null */
export function memoryOf(pid: number): number | null {
    try {
        const out = readFileSync(`/proc/${pid}/statm`, "utf-8");
        const pages = Number(out.split(" ")[1]);
        if (Number.isFinite(pages)) return pages * 4096;
    } catch {
        /* 非 Linux：退回 ps */
    }
    try {
        const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
            encoding: "utf-8",
            timeout: 1500,
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const kb = Number(out);
        return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    } catch {
        return null;
    }
}

/** 关闭时要发信号的那些 pid：记录里的进程 + 它的启动器父进程（vite / tsx / sha.sh） */
export function killPlan(record: InstanceRecordLite | null): number[] {
    if (record === null) return [];
    const out = new Set<number>([record.pid]);
    for (const parent of record.parents.slice(0, 3)) {
        if (/electron-dev|vite|tsx|sha\.sh|npm/.test(parent.command)) out.add(parent.pid);
    }
    return [...out];
}

const SESSION_LIMIT = 2000;

/** 每个 launch 一条日志文件；key 里的路径分隔符不能进文件名 */
export function logFileName(key: string): string {
    // oxlint-disable-next-line no-control-regex -- key 里的分隔符就是 NUL（见 instances.launchKey）
    return `${key.replace(/[\\/]+/g, "_").replace(/\u0000/g, "--")}.log`;
}

interface MutableSession {
    id: number;
    key: string;
    command: string;
    commandLine: string;
    running: boolean;
    startedAt: string;
    lines: string[];
    child: ChildProcess | null;
}

export interface StartInput {
    /** `(worktree, app, launch)` 的 key */
    readonly key: string;
    /** 命令在哪执行（app 目录） */
    readonly appDir: string;
    readonly launch: LaunchSpec;
    /** 声明数据根的绝对路径（app.yaml 的 home 相对 worktree 解析）；给出则强制注入 DIY_HOME */
    readonly home?: string;
}

export class DevRunner {
    private readonly children = new Map<string, ChildProcess>();
    private session: MutableSession | null = null;
    private seq = 0;
    /** 正在 tail 的启动日志（同一时刻只 tail 一条，与「一条命令一个会话」同口径） */
    private tail: { timer: NodeJS.Timeout; logFile: string; offset: number; key: string } | null = null;

    constructor(
        private readonly logDir: string = devLogDir(),
        private readonly spawnFn: typeof spawn = spawn,
    ) {
        mkdirSync(this.logDir, { recursive: true });
    }

    /** 已经拉起、但还没出现在注册表里的 launch（构建 / 启动中） */
    starting(): Set<string> {
        const out = new Set<string>();
        for (const [key, child] of this.children) {
            if (child.exitCode === null && child.signalCode === null) out.add(key);
        }
        return out;
    }

    /** 启动：独立进程组 + 输出落文件；立即返回 pid（不等待构建完成） */
    start(input: StartInput): { pid: number | null; logFile: string } {
        const existing = this.children.get(input.key);
        if (existing && existing.exitCode === null && existing.signalCode === null) {
            return { pid: existing.pid ?? null, logFile: this.logFileFor(input.key) };
        }
        mkdirSync(this.logDir, { recursive: true });
        const logFile = this.logFileFor(input.key);
        const out = createWriteStream(logFile, { flags: "a" });
        out.write(
            `\n===== ${new Date().toISOString()} 启动 ${input.launch.command}（cwd=${input.appDir}）=====\n`,
        );
        // 一条启动命令 = 一段 shell（app.yaml 里写的就是人怎么手工跑它）
        const child = this.spawnFn(input.launch.command, {
            cwd: input.appDir,
            env: launchEnv(
                input.launch,
                process.env,
                input.home,
                (() => {
                    const endpoint = otelEndpoint();
                    return endpoint === null ? undefined : { endpoint };
                })(),
            ),
            shell: true,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout?.pipe(out);
        child.stderr?.pipe(out);
        child.on("exit", () => out.end());
        child.unref();
        this.children.set(input.key, child);
        return { pid: child.pid ?? null, logFile };
    }

    /** 停止：先整组 SIGTERM，2 秒后还活着就 SIGKILL；返回实际发过信号的 pid */
    async stop(key: string, record: InstanceRecordLite | null): Promise<{ killed: number[]; forced: boolean }> {
        const killed: number[] = [];
        const spawned = this.children.get(key);
        if (spawned !== undefined && spawned.pid !== undefined && spawned.exitCode === null) {
            try {
                process.kill(-spawned.pid, "SIGTERM");
                killed.push(spawned.pid);
            } catch {
                try {
                    spawned.kill("SIGTERM");
                    killed.push(spawned.pid);
                } catch {
                    /* 已经退了 */
                }
            }
        }
        for (const pid of killPlan(record)) {
            if (killed.includes(pid)) continue;
            try {
                process.kill(pid, "SIGTERM");
                killed.push(pid);
            } catch {
                /* 已经退了 */
            }
        }
        const watch = record?.pid ?? spawned?.pid;
        let forced = false;
        if (watch !== undefined) {
            for (let i = 0; i < 20; i++) {
                if (!(await alive(watch))) break;
                if (i === 19) {
                    try {
                        process.kill(watch, "SIGKILL");
                        forced = true;
                    } catch {
                        /* 刚好退了 */
                    }
                } else {
                    await sleep(100);
                }
            }
        }
        this.children.delete(key);
        return { killed, forced };
    }

    /**
     * 把一条**启动日志**接进「命令输出」面板（##518 用户口径：启动也要像 build 一样看得见输出）。
     *
     * 启动由 `start()` 拉起独立进程组，输出写的是文件（不占本进程管道）—— 这里只读文件：
     * 逐次 stat 取增量、按行推进 session。实例退出（children 里那条已退）且文件不再增长 ⇒ 会话结束。
     * 只保留尾巴 SESSION_LIMIT 行，与 `run()` 同一套规则。
     */
    watchLog(key: string, logFile: string, commandLine: string): CommandSession {
        this.endSession();
        const session: MutableSession = {
            id: ++this.seq,
            key,
            command: "log",
            commandLine,
            running: true,
            startedAt: new Date().toISOString(),
            lines: [],
            child: null,
        };
        this.session = session;
        const push = (text: string): void => {
            for (const line of stripAnsi(text).split(/\r?\n/)) {
                if (line === "") continue;
                session.lines.push(line);
                if (session.lines.length > SESSION_LIMIT) {
                    session.lines.splice(0, session.lines.length - SESSION_LIMIT);
                }
            }
        };
        let offset = 0;
        // 首屏：文件里已有的一次读完（首次 tail 时日志可能已经有内容）
        try {
            const existing = readFileSync(logFile, "utf-8");
            push(existing);
            offset = Buffer.byteLength(existing);
        } catch {
            /* 还没写 */
        }
        const pump = (): void => {
            let size: number;
            try {
                size = statSync(logFile).size;
            } catch {
                return;
            }
            if (size <= offset) return;
            try {
                const fd = openSync(logFile, "r");
                const buf = Buffer.alloc(size - offset);
                readSync(fd, buf, 0, buf.length, offset);
                closeSync(fd);
                offset = size;
                push(buf.toString("utf-8"));
            } catch {
                /* 读失败就当这一轮没新内容 */
            }
        };
        const timer = setInterval(() => {
            pump();
            const child = this.children.get(key);
            const alive = child !== undefined && child.exitCode === null && child.signalCode === null;
            if (!alive) {
                // 再泵一次，把退出前最后几行读干净
                pump();
                session.running = false;
                this.stopTail();
            }
        }, 300);
        timer.unref?.();
        this.tail = { timer, logFile, offset, key };
        return sessionSnapshotOf(session);
    }

    /** 结束当前会话（切到另一条日志 / 跑构建前先收掉 tail，避免两个来源往同一个会话里写） */
    private endSession(): void {
        this.stopTail();
        if (this.session?.running) this.session.child?.kill("SIGTERM");
    }

    private stopTail(): void {
        if (this.tail !== null) {
            clearInterval(this.tail.timer);
            this.tail = null;
        }
    }

    /** 跑构建 / 检查命令（白名单在调用方校验）；输出逐行进 session */
    run(key: string, appDir: string, command: string): CommandSession {
        this.endSession();
        const session: MutableSession = {
            id: ++this.seq,
            key,
            command,
            commandLine: `./sha.sh ${command}`,
            running: true,
            startedAt: new Date().toISOString(),
            lines: [],
            child: null,
        };
        this.session = session;
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const name of STRIPPED_ENV) delete env[name];
        const child = this.spawnFn("./sha.sh", [command], { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] });
        session.child = child;
        const push = (chunk: Buffer): void => {
            for (const line of stripAnsi(chunk.toString()).split(/\r?\n/)) {
                if (line === "") continue;
                session.lines.push(line);
                if (session.lines.length > SESSION_LIMIT) session.lines.splice(0, session.lines.length - SESSION_LIMIT);
            }
        };
        child.stdout?.on("data", push);
        child.stderr?.on("data", push);
        child.on("exit", (code, signal) => {
            session.running = false;
            session.lines.push(`—— 结束（${signal === null ? `exit ${code ?? "?"}` : signal}）——`);
        });
        return sessionSnapshotOf(session);
    }

    sessionSnapshot(): CommandSession | null {
        return this.session === null ? null : sessionSnapshotOf(this.session);
    }

    clearSession(): void {
        this.stopTail();
        this.session = null;
    }

    dispose(): void {
        this.stopTail();
        for (const child of this.children.values()) {
            if (child.exitCode === null && child.pid !== undefined) {
                try {
                    process.kill(-child.pid, "SIGTERM");
                } catch {
                    /* 忽略 */
                }
            }
        }
        this.children.clear();
    }

    private logFileFor(key: string): string {
        return join(this.logDir, logFileName(key));
    }
}

function sessionSnapshotOf(session: MutableSession): CommandSession {
    return {
        id: session.id,
        key: session.key,
        command: session.command,
        commandLine: session.commandLine,
        running: session.running,
        startedAt: session.startedAt,
        lines: [...session.lines],
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function alive(pid: number): Promise<boolean> {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
    }
}

// ── 打开路径 / 唤出窗口 ─────────────────────────────────────────

export interface OpenResult {
    readonly ok: boolean;
    readonly reason: string;
}

/** 用系统方式打开一个路径 / URL：Finder / VS Code / 终端 / 默认浏览器（macOS；其他平台给近似） */
export function openPath(pathOrUrl: string, mode: "finder" | "editor" | "terminal"): OpenResult {
    const mac = process.platform === "darwin";
    const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(pathOrUrl);
    let cmd: string;
    let args: string[];
    if (mode === "editor") {
        cmd = "code";
        args = [pathOrUrl];
    } else if (mode === "terminal") {
        if (mac) {
            cmd = "open";
            args = ["-a", "Terminal", pathOrUrl];
        } else {
            cmd = "x-terminal-emulator";
            args = [`--working-directory=${pathOrUrl}`];
        }
    } else if (mac) {
        // Finder 打开本地路径 / 默认浏览器打开 URL —— 都是 `open`
        cmd = "open";
        args = [pathOrUrl];
    } else {
        cmd = "xdg-open";
        args = [pathOrUrl];
    }
    try {
        const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
        child.on("error", () => undefined);
        child.unref();
        return { ok: true, reason: `${cmd} ${args.join(" ")}${isUrl ? "（默认浏览器）" : ""}` };
    } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
}

/**
 * 把目标窗口拉到前台：macOS 走 System Events（与 diy-app 的 `focusProcess` 同一手法）。
 * **同步取结果**：失败（没辅助功能权限 / 进程已走）要如实报给用户，不能先回 ok 再说。
 */
export function focusPid(pid: number): OpenResult {
    if (process.platform !== "darwin") {
        return { ok: false, reason: `本平台（${process.platform}）暂不支持按 pid 前置窗口` };
    }
    try {
        execFileSync(
            "osascript",
            ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`],
            { timeout: 3000, stdio: ["ignore", "pipe", "pipe"] },
        );
        return { ok: true, reason: `已把 pid ${pid} 拉到前台` };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const hint = message.includes("-1743")
            ? "（系统设置 → 隐私与安全性 → 自动化：允许 diy 控制 System Events）"
            : "";
        return { ok: false, reason: `${message}${hint}` };
    }
}

/** 打开 CDP 端点：Electron 的 /json 列表就是「所有可调试页面」 */
export function cdpUrl(port: number | null): string | null {
    if (port === null || port <= 0) return null;
    return `http://127.0.0.1:${port}/json`;
}
