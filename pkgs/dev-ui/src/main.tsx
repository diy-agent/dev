/**
 * main.tsx —— 挂载入口。
 *
 * 只做三件事：
 *   1. 建 rpc 桥（Electron 走 preload，浏览器自己连 `/rpc` —— ##531）；
 *   2. 建 store / slot 注册表 / 领域客户端，装进 `UiContext`；
 *   3. 渲染 `<Shell>`（`shell.tsx`：页模板 + 导航 + 标题栏，壳本身来自
 *      `@diy-agent/workbench-shell`）。
 *
 * **这里不再有布局**：标题栏 / 导航 / 状态栏都在壳里，本文件只管装配与轮询。
 * 原来那些模块级的 `let selection` / `toastText` + 手写 `render()` 也删了 ——
 * 它们要服务「同一个渲染入口」这个前提，而壳把界面拆成了导航与内容两个渲染点。
 */
import { createRoot } from "react-dom/client";
import type { AgentClient } from "@diy-agent/agent-client";
import { createRpcAgentClient } from "@diy-agent/dev-agent";
import type { CommandSession, DevSnapshot, LaunchStatus } from "@diy-agent/dev-core/shared";

import { Assistant } from "./assistant.js";
import { createDevClient, type PageBridge } from "./client.js";
import { SnapshotStore } from "./store.js";
import { SlotRegistry } from "./slots.js";
import { Toast, Shell } from "./shell.js";
import type { UiContext } from "./app.js";

/** preload / web 桥：`page.invoke` 是唯一需要的方法（页面清单不再是界面的一部分 —— 见 shell.tsx） */
type WorkbenchBridge = PageBridge;

const injected = (window as unknown as { workbench?: WorkbenchBridge }).workbench;

/** 桥的两种来源：Electron 走 preload 注入，浏览器自己连 `/rpc`（`dev web`，##531） */
async function bridgeOf(): Promise<{ bridge: WorkbenchBridge; agentClient?: AgentClient }> {
    if (injected !== undefined) return { bridge: injected };
    const { createWebBridge } = await import("./web-bridge.js");
    const web = await createWebBridge();
    // dev-fs（`fs.ts`）从 `window.transport` 取传输：web 版接到同一条 ws 上，
    // 文件能力的两形态共用一份代码（与 Electron 版同一个入口）
    (window as unknown as { transport?: unknown }).transport = web.transport;
    // 悬浮助手走同一条 /rpc（`diy.dev.agent`）；Electron 形态没有这条 ws，先不挂助手
    return { bridge: web.bridge as WorkbenchBridge, agentClient: createRpcAgentClient(web.binding) };
}

async function boot(): Promise<void> {
    const { bridge, agentClient } = await bridgeOf();
    /** 领域式客户端：方法名与入参形状全收在 `client.ts`，组件只谈业务语义 */
    const client = createDevClient(bridge as PageBridge, "dev");

    const store = new SnapshotStore<DevSnapshot | null>(null);
    /** 命令输出（启动日志 / build 输出共用一条会话）—— 与快照分开：刷新节奏与变化来源都不同 */
    const session = new SnapshotStore<CommandSession | null>(null);
    const slots = new SlotRegistry();
    slots.declare("sidebar");
    slots.declare("detail");

    const ctx: UiContext = { store, session, slots, client };

    // ── 第一个 Slot 贡献：运行时卡（证明扩展点能用，且不需要碰 app.tsx） ──────────
    slots.register<{ ctx: UiContext; launch: LaunchStatus }>("detail", {
        id: "runtime",
        order: 10,
        render: ({ launch }) => {
            const runtime = launch.runtime;
            if (runtime === null) return <span className="text-on-surface-variant">（未运行）</span>;
            const minutes = Math.floor(runtime.uptimeMs / 60_000);
            return (
                <span>
                    已运行 {minutes} 分钟 · 常驻{" "}
                    {runtime.memBytes === null ? "-" : `${String(Math.round(runtime.memBytes / 1024 / 1024))} MB`}
                </span>
            );
        },
    });

    // ── 轮询：主进程给什么就推什么；store 负责「没变就不通知」 ─────────────────
    async function tick(): Promise<void> {
        try {
            const [snap, sess] = await Promise.all([client.snapshot(), client.session()]);
            store.set(snap);
            // 会话按「行数 + running」判等：内容没长就不必惊动订阅者
            session.set(sess, (a, b) =>
                a === b ||
                (a !== null && b !== null && a.id === b.id && a.running === b.running && a.lines.length === b.lines.length),
            );
        } catch (error) {
            console.error("[ui] 取快照失败", error);
        }
    }
    void tick();
    setInterval(() => void tick(), 1000);

    const container = document.getElementById("root");
    if (container === null) throw new Error("index.html 缺 #root");

    createRoot(container).render(
        <>
            <Shell ctx={ctx} />
            <Toast />
            {agentClient === undefined ? null : <Assistant client={agentClient} />}
        </>,
    );
}

void boot();
