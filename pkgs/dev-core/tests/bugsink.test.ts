// bugsink.test.ts —— BugsinkManager：shebang 解析 / 退避，加一条真进程生命周期（假 venv）。
//
// 为什么用假 venv：真 Bugsink 是 122MB 的 Python venv；这里只验「管生命周期」的代码
// （起 → 健康 → status → 停），用一份 5 行 shell 脚本冒充 bugsink-manage 就够。

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BugsinkManager, bugsinkRestartDelayMs, shebangInterpreter } from "../src/bugsink.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    for (const fn of cleanups.reverse()) await fn();
    cleanups.length = 0;
});

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const address = srv.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            srv.close(() => resolve(port));
        });
    });
}

/** 假安装：venv/bin/bugsink-manage 是一个直接听端口回 302 的 shell 脚本 */
function fakeInstall(root: string, nodePath: string): string {
    const install = join(root, "install");
    mkdirSync(join(install, "app"), { recursive: true });
    mkdirSync(join(install, "venv", "bin"), { recursive: true });
    writeFileSync(join(install, "venv", "pyvenv.cfg"), "home = /fake\nversion = 3.14.5\n");
    const script = join(install, "venv", "bin", "bugsink-manage");
    const code = `const p=process.argv[1].split(":")[1];require("node:http").createServer((q,s)=>{s.writeHead(302,{location:"/"});s.end()}).listen(Number(p),"127.0.0.1");`;
    writeFileSync(script, `#!/bin/sh\nexec ${JSON.stringify(nodePath)} -e ${JSON.stringify(code)} "$2"\n`);
    chmodSync(script, 0o755);
    return install;
}

describe("shebangInterpreter", () => {
    it("取 #! 行里的解释器路径（venv 脚本第一行的实际形状）", () => {
        expect(shebangInterpreter("#!/Users/ccc/.diy2/monitor/bugsink/venv/bin/python3\nimport x\n")).toBe(
            "/Users/ccc/.diy2/monitor/bugsink/venv/bin/python3",
        );
    });

    it("没有 shebang / 空内容 → null（不抛）", () => {
        expect(shebangInterpreter("")).toBeNull();
        expect(shebangInterpreter("import os\n")).toBeNull();
        expect(shebangInterpreter("#!   \n")).toBeNull();
    });
});

describe("bugsinkRestartDelayMs", () => {
    it("1s → 2s → 4s … 上限 60s", () => {
        expect(bugsinkRestartDelayMs(1)).toBe(1000);
        expect(bugsinkRestartDelayMs(3)).toBe(4000);
        expect(bugsinkRestartDelayMs(10)).toBe(60_000);
    });
});

describe("BugsinkManager 生命周期（假 venv）", () => {
    it("start → running；stop → 停掉且不再跑；status 落盘", async () => {
        const root = mkdtempSync(join(tmpdir(), "dev-bugsink-"));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const installDir = fakeInstall(root, process.execPath);
        const port = await freePort();
        const manager = new BugsinkManager({
            rootDir: join(root, "run"),
            installDir,
            port,
            log: () => undefined,
        });
        cleanups.push(async () => {
            await manager.stop().catch(() => undefined);
        });

        expect((await manager.status()).running).toBe(false);
        const started = await manager.start({ explicit: true });
        expect(started.running).toBe(true);
        expect(started.pid).not.toBeNull();
        expect(started.url).toBe(`http://127.0.0.1:${String(port)}/`);

        const stopped = await manager.stop();
        expect(stopped.running).toBe(false);
        expect(stopped.supervise.intent).toBe("stopped");
    }, 30_000);
});
