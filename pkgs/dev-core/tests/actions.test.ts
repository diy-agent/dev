import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevRunner, cdpUrl, killPlan, launchEnv, logFileName, stripAnsi } from "../src/actions.js";
import type { InstanceRecordLite } from "../src/instances.js";
import { isBuildCommand, type LaunchSpec } from "../src/shared.js";

const launch = (patch: Partial<LaunchSpec> = {}): LaunchSpec => ({
    id: "lab",
    command: "./sha.sh lab",
    entries: [{ kind: "app" }],
    ...patch,
});

describe("launchEnv", () => {
    it("剔除继承的数据根类变量，注入 launch / 不抢焦点 / 开发环境", () => {
        const env = launchEnv(launch(), {
            PATH: "/bin",
            DIY_HOME: "/Users/ccc/.diy",
            DIY_ENV: "production",
            DIY_VARIANT: "prod",
            DIY_LAUNCH: "web-8123",
            DIY_INSTANCE_REGISTRY: "/tmp/reg",
        });
        expect(env["PATH"]).toBe("/bin");
        expect(env["DIY_HOME"]).toBeUndefined();
        expect(env["DIY_ENV"]).toBe("development");
        expect(env["DIY_NO_FOCUS"]).toBe("1");
        expect(env["DIY_LAUNCH"]).toBe("lab");
        // 注册表覆盖保留：测试 / 隔离场景要能看见自己拉起的实例
        expect(env["DIY_INSTANCE_REGISTRY"]).toBe("/tmp/reg");
    });

    it("app.yaml 写的 env（web 的 PORT）叠在上面", () => {
        const env = launchEnv(launch({ id: "web-8123", env: { PORT: "8123" } }), { PATH: "/bin" });
        expect(env["PORT"]).toBe("8123");
        expect(env["DIY_LAUNCH"]).toBe("web-8123");
    });
});

describe("killPlan", () => {
    const record = (parents: InstanceRecordLite["parents"]): InstanceRecordLite => ({
        pid: 100,
        app: "diy-chat",
        launch: "lab",
        worktree: "/repo",
        name: null,
        mode: "source",
        port: null,
        diyHome: "/h",
        variant: "lab",
        env: "development",
        argv: [],
        cwd: "",
        startedAt: "",
        updatedAt: "",
        parents,
    });

    it("记录里的进程一定在内", () => {
        expect(killPlan(record([]))).toEqual([100]);
    });

    it("启动器父进程（vite / tsx / sha.sh / electron-dev）一并收掉", () => {
        const plan = killPlan(
            record([
                { pid: 90, command: "node --import tsx scripts/electron-dev.mts" },
                { pid: 80, command: "/bin/zsh" },
            ]),
        );
        expect(plan).toContain(90);
        expect(plan).not.toContain(80);
    });

    it("没有记录 = 不杀任何东西", () => {
        expect(killPlan(null)).toEqual([]);
    });
});

describe("stripAnsi / cdpUrl / 日志名 / 命令白名单", () => {
    it("去掉颜色转义", () => {
        expect(stripAnsi("\u001b[32m✓\u001b[0m 通过")).toBe("✓ 通过");
    });

    it("CDP 地址按端口生成，没有端口 = null", () => {
        expect(cdpUrl(61692)).toBe("http://127.0.0.1:61692/json");
        expect(cdpUrl(null)).toBeNull();
        expect(cdpUrl(0)).toBeNull();
    });

    it("日志文件名不含路径分隔符 / NUL（一行一个 launch）", () => {
        expect(logFileName("/repo\u0000chat\u0000lab")).toBe("_repo--chat--lab.log");
        expect(logFileName("/wt/t502\u0000web\u0000web-8123")).toBe("_wt_t502--web--web-8123.log");
    });

    it("只认构建白名单", () => {
        for (const command of ["build", "check", "test", "sync", "build-pkgs", "clean"]) {
            expect(isBuildCommand(command)).toBe(true);
        }
        expect(isBuildCommand("rm -rf /")).toBe(false);
        expect(isBuildCommand(undefined)).toBe(false);
    });
});

describe("DevRunner.watchLog：启动日志接进命令输出面板（##518）", () => {
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

    it("已有内容 + 后续追加都会进 session（tail 而不是一次性读）", async () => {
        const dir = mkdtempSync(join(tmpdir(), "dev-log-"));
        const file = join(dir, "lab.log");
        writeFileSync(file, "启动前的一行\n");
        const runner = new DevRunner(dir);
        const s1 = runner.watchLog("k", file, "启动 chat.lab");
        expect(s1.lines).toEqual(["启动前的一行"]);
        appendFileSync(file, "构建中…\n端口 18888\n");
        await sleep(700);
        const s2 = runner.sessionSnapshot();
        expect(s2?.lines).toContain("端口 18888");
        runner.dispose();
        rmSync(dir, { recursive: true, force: true });
    });

    it("实例不在跑（没有子进程）⇒ 会话标结束，但已读到的行保留", async () => {
        const dir = mkdtempSync(join(tmpdir(), "dev-log-"));
        const file = join(dir, "lab.log");
        writeFileSync(file, "只有这一行\n");
        const runner = new DevRunner(dir);
        runner.watchLog("k", file, "启动 chat.lab");
        await sleep(500);
        const s = runner.sessionSnapshot();
        expect(s?.running).toBe(false);
        expect(s?.lines).toContain("只有这一行");
        runner.dispose();
        rmSync(dir, { recursive: true, force: true });
    });
});

describe("launchEnv × OTel（调用链注入）", () => {
    it("不给 otel ⇒ 进程里不出现任何 OTEL_*（继承来的也要清掉）", () => {
        const env = launchEnv(launch(), {
            PATH: "/bin",
            OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9999",
            OTEL_SERVICE_NAME: "someone-else",
        });
        expect(env["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBeUndefined();
        expect(env["OTEL_SERVICE_NAME"]).toBeUndefined();
    });

    it("给了 otel ⇒ 注入 endpoint + `<app>-<launch>` 服务名（Jaeger 里好筛）", () => {
        const env = launchEnv(launch(), { PATH: "/bin" }, "/tmp/home", {
            endpoint: "http://127.0.0.1:4318",
            serviceName: "diy2-lab-smoke",
        });
        expect(env["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe("http://127.0.0.1:4318");
        expect(env["OTEL_SERVICE_NAME"]).toBe("diy2-lab-smoke");
    });

    it("继承的是**本机**端点 ⇒ 照旧清掉（那是 shell 里的一次实验，dev 自己管本机采集端）", () => {
        const env = launchEnv(
            launch(),
            {
                PATH: "/bin",
                OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
                OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic xxx",
            },
            undefined,
            { endpoint: "http://127.0.0.1:4319" },
        );
        // 换成 dev 自己那个，而不是继承来的那个端口
        expect(env["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe("http://127.0.0.1:4319");
        // 凭证跟着端点一起消失：只清端点、留 Authorization = 把云端凭证发给本机 Jaeger
        expect(env["OTEL_EXPORTER_OTLP_HEADERS"]).toBeUndefined();
    });

    it("继承的是**外部**后端（Langfuse / Logfire）⇒ 保留端点与认证头，不拿 Jaeger 覆盖", () => {
        const env = launchEnv(
            launch(),
            {
                PATH: "/bin",
                OTEL_EXPORTER_OTLP_ENDPOINT: "https://jp.cloud.langfuse.com/api/public/otel",
                OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic abc",
                OTEL_SERVICE_NAME: "my-diy2",
            },
            "/tmp/home",
            { endpoint: "http://127.0.0.1:4318" },
        );
        expect(env["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe("https://jp.cloud.langfuse.com/api/public/otel");
        expect(env["OTEL_EXPORTER_OTLP_HEADERS"]).toBe("Authorization=Basic abc");
        expect(env["OTEL_SERVICE_NAME"]).toBe("my-diy2");
        // Jaeger 那边一个键都不该出现（否则两条出口各说各话）
        expect(JSON.stringify(env)).not.toContain("4318");
    });

    it("外部后端但没给服务名 ⇒ 补一个 `<app>-<launch>`，云后台能按服务筛", () => {
        const env = launchEnv(
            launch(),
            { PATH: "/bin", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://cloud.langfuse.com/api/public/otel/v1/traces" },
            undefined,
            { endpoint: "http://127.0.0.1:4318" },
        );
        expect(env["OTEL_SERVICE_NAME"]).toBe("diy2-lab");
        expect(env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]).toBe("https://cloud.langfuse.com/api/public/otel/v1/traces");
    });

    it("app.yaml 自己的 env 优先于注入（显式声明就是最终值）", () => {
        const env = launchEnv(
            launch({ env: { OTEL_SERVICE_NAME: "explicit" } }),
            { PATH: "/bin" },
            undefined,
            { endpoint: "http://127.0.0.1:4318", serviceName: "auto" },
        );
        expect(env["OTEL_SERVICE_NAME"]).toBe("explicit");
        expect(env["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe("http://127.0.0.1:4318");
    });
});
