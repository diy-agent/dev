/**
 * activity.tsx —— dev「运转」页：用 Perspective（FINOS）看**跨实例的事件流**。
 *
 * 数据源：主进程 `events.rows`（dev-core `EventsManager` 读各实例 home 的本地 trace jsonl，
 * 增量解析成一行一个 span）。页面 2s 轮询 → 有新行就 `table.replace(rows)`（同 schema 原地刷新，
 * 视图配置不丢），然后把同一个 `<perspective-viewer>` 交给用户自由透视：
 * 表格 / 图表切换 + 筛选（实例 / kind / model / provider / 状态…）+ 分组聚合（cost / tokens 求和）。
 *
 * 为什么是 Perspective 而不是再画一个 Recharts 面板：要的是「任意列筛选 + 任意行/列透视 +
 * 实时表」的探查能力，自己写等于重造一个 BI。（recharts 那页仍在：它是固定 dashboard。）
 *
 * 打包注意：Perspective 的 wasm / worker 用它的 `*.inline.js` 入口（wasm 内联进 bundle，
 * 不依赖运行时另发文件）；插件的样式由它们自己的模块带进来。esbuild 一个 bundle 即可。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { ActivityRow, EventsSnapshot, EventsSource } from "@diy-agent/dev-core/shared";
import type { UiContext } from "./app.js";

/** 只用到的那几个方法（Perspective 的 TS 类型在 wasm d.ts 里，这里给最小面） */
interface PerspectiveTable {
    replace(input: unknown): Promise<void>;
}
interface PerspectiveClient {
    table(input: unknown): Promise<PerspectiveTable>;
}
interface PerspectiveViewer extends HTMLElement {
    load(table: unknown): Promise<void>;
    save(): Promise<unknown>;
    restore(config: unknown): Promise<void>;
}

const CONFIG_KEY = "dev.activity.perspective.config";

/** perspective worker 是单例：多次挂载页面别重复起 */
let clientPromise: Promise<PerspectiveClient> | null = null;
let modulesPromise: Promise<void> | null = null;

// 这两个入口是打包后的 JS（包里没有 .d.ts，声明在 ./perspective-inline.d.ts）：
// 必须写成**字面量**的 import —— esbuild 才会把它们打进 bundle（变量路径会原样留给浏览器，
// 浏览器解析不了裸包名）。
async function perspectiveClient(): Promise<PerspectiveClient> {
    clientPromise ??= (async () => {
        const mod = (await import("@finos/perspective/dist/esm/perspective.inline.js")) as unknown as {
            default: { worker(): Promise<PerspectiveClient> };
        };
        return mod.default.worker();
    })();
    return clientPromise;
}

/** 注册 `<perspective-viewer>` 元素 + 两个默认插件（datagrid = 表格；d3fc = 图表） */
async function ensurePerspectiveModules(): Promise<void> {
    modulesPromise ??= (async () => {
        await import("@finos/perspective-viewer/dist/esm/perspective-viewer.inline.js");
        await import("@finos/perspective-viewer-datagrid");
        await import("@finos/perspective-viewer-d3fc");
    })();
    return modulesPromise;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

const WINDOW_CHOICES = [15, 30, 60, 240] as const;

export function ActivityPage(props: { ctx: UiContext }): React.JSX.Element {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewerRef = useRef<PerspectiveViewer | null>(null);
    const tableRef = useRef<PerspectiveTable | null>(null);
    const [windowMin, setWindowMin] = useState<number>(30);
    const [auto, setAuto] = useState<boolean>(true);
    const [meta, setMeta] = useState<{
        at: number;
        count: number;
        sources: readonly EventsSource[];
        truncated: boolean;
    } | null>(null);
    const [error, setError] = useState<string | null>(null);

    /** 把新一批行灌进表（表不存在就建；schema 变了就重建并重新 load 进 viewer） */
    const pushRows = useCallback(async (rows: readonly ActivityRow[]): Promise<void> => {
        if (rows.length === 0) return;
        const client = await perspectiveClient();
        const viewer = viewerRef.current;
        try {
            if (tableRef.current === null) {
                const table = await client.table(rows);
                tableRef.current = table;
                if (viewer !== null) await viewer.load(table);
                return;
            }
            await tableRef.current.replace(rows);
        } catch {
            // schema 变了（某列第一次拿到非 null 值等）：重建表，保留 viewer 的配置
            const table = await client.table(rows);
            tableRef.current = table;
            if (viewer !== null) {
                const config = await viewer.save().catch(() => undefined);
                await viewer.load(table);
                if (config !== undefined) await viewer.restore(config).catch(() => undefined);
            }
        }
    }, []);

    // 挂载一次：注册模块 + 建 `<perspective-viewer>` + 恢复上次的透视配置
    useEffect(() => {
        const host = hostRef.current;
        if (host === null) return undefined;
        let cancelled = false;
        void (async () => {
            try {
                await ensurePerspectiveModules();
                if (cancelled) return;
                if (viewerRef.current !== null) return;
                const viewer = document.createElement("perspective-viewer") as PerspectiveViewer;
                viewer.style.display = "block";
                viewer.style.width = "100%";
                viewer.style.height = "100%";
                viewer.style.minHeight = "220px";
                host.replaceChildren(viewer);
                viewerRef.current = viewer;
                viewer.addEventListener("perspective-config-update", () => {
                    void viewer
                        .save()
                        .then((config) => {
                            try {
                                localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
                            } catch {
                                // 存不下就下次从头选（不影响当前视图）
                            }
                        })
                        .catch(() => undefined);
                });
                try {
                    const saved = localStorage.getItem(CONFIG_KEY);
                    if (saved !== null) await viewer.restore(JSON.parse(saved) as unknown).catch(() => undefined);
                } catch {
                    // 旧的坏配置：忽略
                }
            } catch (e: unknown) {
                if (!cancelled) setError(errorText(e));
            }
        })();
        return () => {
            cancelled = true;
        };
    }, []);

    // 拉数：首轮 + 轮询（auto 关了就只在首次/换窗口时拉一次）
    useEffect(() => {
        let cancelled = false;
        const fetchOnce = async (): Promise<void> => {
            try {
                const snap = await props.ctx.client.events.rows({ windowMin });
                if (cancelled) return;
                setMeta({ at: snap.at, count: snap.rows.length, sources: snap.sources, truncated: snap.truncated });
                setError(null);
                await pushRows(snap.rows);
            } catch (e: unknown) {
                if (!cancelled) setError(errorText(e));
            }
        };
        void fetchOnce();
        if (!auto) return () => { cancelled = true; };
        const timer = setInterval(() => void fetchOnce(), 2000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [props.ctx.client, windowMin, auto, pushRows]);

    const totalSources = meta?.sources.length ?? 0;
    const errored = meta?.sources.filter((s) => s.error !== undefined) ?? [];
    return (
        <div className="flex h-full min-h-0 flex-col gap-1 p-1 text-xs">
            <div className="flex flex-wrap items-center gap-2 px-1">
                <span className="font-medium">事件流 · 跨实例运转</span>
                <label className="flex items-center gap-1 text-muted-foreground">
                    窗口
                    <select
                        className="rounded border border-outline bg-surface px-1 py-0.5 text-xs"
                        value={windowMin}
                        onChange={(event) => setWindowMin(Number(event.target.value))}
                    >
                        {WINDOW_CHOICES.map((minute) => (
                            <option key={minute} value={minute}>
                                最近 {minute} 分钟
                            </option>
                        ))}
                    </select>
                </label>
                <label className="flex items-center gap-1 text-muted-foreground">
                    <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
                    实时（2s）
                </label>
                {meta === null ? null : (
                    <span className="text-muted-foreground">
                        {String(meta.count)} 行 · {String(totalSources)} 个实例 ·{" "}
                        {new Date(meta.at).toLocaleTimeString("zh-CN", { hour12: false })}
                        {meta.truncated ? " · 已截断（看最近的行）" : ""}
                        {errored.length > 0 ? ` · ${String(errored.length)} 个源出错` : ""}
                    </span>
                )}
                {error === null ? null : <span className="text-destructive">{error}</span>}
            </div>
            <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden rounded border border-outline/60" />
        </div>
    );
}
