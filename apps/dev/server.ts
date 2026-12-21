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
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
    builtinModelPricing,
    builtinProviderStrategies,
    createAgentRuntime,
    createFileModelStore,
    createMemoryStore,
    createSafeAgent,
    DEFAULT_HUMAN,
} from "@diy-agent/agent-runtime";
import { repoRootOf } from "@diy-agent/dev-core";
import { bindAgentRpc } from "@diy-agent/dev-agent/server";
import { bindFsHandlers } from "@diy-agent/dev-fs";
import { startDevServer } from "@diy-agent/dev-server";
import * as devPage from "@diy-agent/dev-page";
import { buildTools, detectPreferredShell, makeShellTool } from "@diy-agent/tools";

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

// ── 悬浮助手：agent runtime（内存会话）+ RPC 传输（同一条 /rpc 连接）──────────────
//
// 模型配置**只读 diy2 的配置**：diy2 的 model.yaml 是 provider / 账号 / defaultModel 的真源。
// 用 DIY_MODEL_CONFIG 显式指过去（不改 diy2 数据根）；`DEV_AGENT_MODEL_CONFIG` 可覆盖。
// 会话 store 是 memory：刷新页面还在（进程内），重启 dev web 就清空，不落盘。
const agentModelConfig =
    process.env["DEV_AGENT_MODEL_CONFIG"] ??
    process.env["DIY_MODEL_CONFIG"] ??
    join(homedir(), ".diy2", "model.yaml");
if (process.env["DIY_MODEL_CONFIG"] === undefined && existsSync(agentModelConfig)) {
    process.env["DIY_MODEL_CONFIG"] = agentModelConfig;
}
if (!existsSync(agentModelConfig)) {
    console.warn(`[dev] 没找到 agent 模型配置：${agentModelConfig}（助手会提示未配置模型）`);
}

/** 助手工具：与 agent-demo 同一套（read / write / edit + shell），cwd 限定在本仓库 */
function buildAgentTools() {
    const shellSpec = detectPreferredShell();
    const shellKind = shellSpec.kind === "pwsh" ? "pwsh" : "bash";
    return buildTools({
        cwd: worktree,
        extraTools: {
            [shellKind]: makeShellTool(shellSpec, {
                cwd: worktree,
                limits: { bashTimeoutMs: 120_000 },
            }),
        },
    });
}

const shellSpec = detectPreferredShell();
const shellKind = shellSpec.kind === "pwsh" ? "pwsh" : "bash";

/**
 * 本轮 / 累计花费（USD）：`turn.usage` 报本轮实时值、`run.finished` 落定后并入累计；
 * 进 snapshot.context.vars.cost（内存，重启清）。
 *
 * 为什么不能只看 `run.finished`：runtime 发 `context.changed` 在 `run.finished` 之前，
 * 那时累计还没更新 → 界面本轮看不到花费。所以 turn.usage 阶段就要把「已定累计 + 本轮」算进去。
 */
interface CostState {
    /** 已收尾轮次的累计（USD） */
    base: number;
    /** 本轮已花（turn.usage 的 running.cost，未收尾时在） */
    run?: number;
    /** 上一轮收尾金额 */
    last?: number;
}
const agentCosts = new Map<string, CostState>();
const costTotalOf = (state: CostState): number => state.base + (state.run ?? 0);
const agentRuntime = createAgentRuntime({
    store: createMemoryStore(),
    modelStore: createFileModelStore(),
    hooks: {
        onEvent: (threadId, event) => {
            const state = agentCosts.get(threadId) ?? { base: 0 };
            if (event.type === "turn.usage") {
                const running = event.running?.cost ?? event.cost;
                if (typeof running !== "number") return;
                agentCosts.set(threadId, { ...state, run: running });
                return;
            }
            if (event.type === "run.finished") {
                const cost = event.cost ?? state.run;
                if (typeof cost !== "number") return;
                const { run: _run, ...rest } = state;
                agentCosts.set(threadId, { ...rest, base: state.base + cost, last: cost });
            }
        },
    },
    context: (threadId) => {
        const state = agentCosts.get(threadId);
        if (state === undefined) return {};
        return {
            vars: {
                cost: {
                    total: costTotalOf(state),
                    ...(state.run === undefined ? {} : { run: state.run }),
                    ...(state.last === undefined ? {} : { last: state.last }),
                },
            },
        };
    },
    agents: {
        assistant: createSafeAgent({
            id: "assistant",
            pricing: builtinModelPricing(),
            providerStrategies: builtinProviderStrategies(),
            human: DEFAULT_HUMAN,
            bot: {
                id: "dev-assistant",
                name: "dev 助手",
                color: "#6366f1",
                persona:
                    "你在 dev 启动器里（web/桌面同一套页面）。回答简洁，可用 Markdown 排版；" +
                    "读写文件用 read / write / edit，跑命令用 shell；不确定的先看文件再回答。",
                modelKey: "",
            },
            tools: buildAgentTools(),
            toolsHint: {
                files: `读写文件用 read / write / edit，工作目录 ${worktree}`,
                shell: `跑命令用 ${shellKind}`,
            },
            context: () => `当前仓库：${worktree}。工具工作目录就是仓库根，模型配置只读 diy2 的那份（不落盘）。`,
        }),
    },
});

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
        bindAgentRpc(binding, { runtime: agentRuntime, agentId: "assistant" });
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
