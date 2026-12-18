/**
 * activity.tsx —— dev「运转」页：用 Perspective（FINOS）看**跨实例的事件流**（表 + 图表 + 钻取）。
 *
 * 数据源：主进程 `events.rows`（dev-core `EventsManager` 读各实例 home 的本地 trace jsonl，
 * 增量解析成一行一个 span）。页面 2s 轮询 → 有新行就 `table.replace(rows)`（同 schema 原地刷新），
 * 然后把同一个 `<perspective-viewer>` 交给用户自由透视：
 *   · 一键图表预设：花费/耗时按实例、花费/token/耗时随时间（`minute`）、token 按模型、耗时按工具；
 *   · 表格模式 + Perspective 自己的筛选 / 分组 / 度量拖拽；
 *   · **钻取**：点图表柱子或表格行（`perspective-click`）→ 右侧面板看选中维度、同 trace 的 span 序列、
 *     匹配行的汇总（花费 / token / 耗时）与最慢几条；可一键在视图里按这些维度过滤。
 *
 * 打包注意：Perspective 的 wasm / worker 用它的 `*.inline.js` 入口（wasm 内联进 bundle）；
 * 主题 css（perspective-theme.css）定义 `--d3fc-series` 等图表颜色变量，由 index.html 引入 ——
 * 少它图表插件会直接抛 `Cannot read properties of null (reading 'opacity')`。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ActivityRow, EventsSnapshot, EventsSource } from "@diy-agent/dev-core/shared";
import { AnalysisViews } from "./activity-views.js";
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
/** Perspective 主题名（对应 index.html 里引入的 perspective-theme.css） */
const THEME = "Pro Dark";

/** 图表/表格一键预设（`restore` 的 config 片段；都带 theme） */
interface Preset {
    readonly id: string;
    readonly label: string;
    readonly config: Record<string, unknown>;
}
const PRESETS: readonly Preset[] = [
    {
        id: "table",
        label: "表格",
        config: {
            plugin: "Datagrid",
            group_by: [],
            columns: [
                "time",
                "instance",
                "kind",
                "span",
                "model",
                "provider",
                "inputTokens",
                "outputTokens",
                "cost",
                "ttfbMs",
                "durationMs",
                "tool",
                "brief",
                "status",
                "chatId",
                "traceId",
            ],
            sort: [["ts", "desc"]],
        },
    },
    {
        id: "cost-instance",
        label: "花费·按实例",
        config: {
            plugin: "Y Bar",
            group_by: ["instance"],
            columns: ["cost"],
            aggregates: { cost: "sum" },
        },
    },
    {
        id: "cost-time",
        label: "花费·随时间",
        config: {
            plugin: "Y Bar",
            group_by: ["minute"],
            columns: ["cost"],
            aggregates: { cost: "sum" },
            sort: [["minute", "asc"]],
        },
    },
    {
        id: "tokens-model",
        label: "token·按模型",
        config: {
            plugin: "Y Bar",
            group_by: ["model"],
            columns: ["inputTokens", "outputTokens"],
            aggregates: { inputTokens: "sum", outputTokens: "sum" },
        },
    },
    {
        id: "cost-model-time",
        label: "花费·模型×时间",
        config: {
            plugin: "Y Line",
            group_by: ["minute"],
            split_by: ["model"],
            columns: ["cost"],
            aggregates: { cost: "sum" },
        },
    },
    {
        id: "duration-tool",
        label: "耗时·按工具",
        config: {
            plugin: "Y Bar",
            group_by: ["tool"],
            columns: ["durationMs"],
            aggregates: { durationMs: "sum" },
            filter: [["kind", "==", "tool"]],
        },
    },
    {
        id: "duration-time",
        label: "耗时·随时间",
        config: {
            plugin: "Y Bar",
            group_by: ["minute"],
            columns: ["durationMs"],
            aggregates: { durationMs: "sum" },
            sort: [["minute", "asc"]],
        },
    },
];
const DEFAULT_PRESET = "cost-time";

/** 钻取时用来「匹配同维度行」的列（均为字符串列） */
const DIM_KEYS = [
    "instance",
    "launch",
    "kind",
    "span",
    "status",
    "model",
    "provider",
    "tool",
    "minute",
    "chatId",
    "turnId",
    "traceId",
] as const;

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

function dimValuesOf(row: Record<string, unknown>): [string, string][] {
    const out: [string, string][] = [];
    for (const key of DIM_KEYS) {
        const value = row[key];
        if (typeof value === "string" && value !== "") out.push([key, value]);
    }
    return out;
}

function money(value: number): string {
    return `$${value.toFixed(4)}`;
}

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
    const [rows, setRows] = useState<ActivityRow[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [preset, setPreset] = useState<string>(DEFAULT_PRESET);
    const [mode, setMode] = useState<"perspective" | "views">("perspective");
    const [drill, setDrill] = useState<Record<string, unknown> | null>(null);
    /** 首张表 load 完之后要 restore 的配置（存档的 / 默认预设）——列还没进 schema 前 restore 不生效 */
    const pendingConfigRef = useRef<{ config: Record<string, unknown>; presetId: string } | null>(null);

    /** 把新一批行灌进表（表不存在就建；schema 变了就重建并重新 load 进 viewer） */
    const pushRows = useCallback(async (next: readonly ActivityRow[]): Promise<void> => {
        if (next.length === 0) return;
        const client = await perspectiveClient();
        const viewer = viewerRef.current;
        try {
            if (tableRef.current === null) {
                const table = await client.table(next);
                tableRef.current = table;
                if (viewer !== null) {
                    await viewer.load(table);
                    const pending = pendingConfigRef.current;
                    if (pending !== null) {
                        pendingConfigRef.current = null;
                        try {
                            await viewer.restore(pending.config);
                            setPreset(pending.presetId);
                            setError(null);
                        } catch {
                            // 存档配置坏了（如旧版本留下的）：丢掉，回到默认预设
                            localStorage.removeItem(CONFIG_KEY);
                            const fallback = PRESETS.find((item) => item.id === DEFAULT_PRESET);
                            if (fallback !== undefined) {
                                await viewer
                                    .restore({ ...fallback.config, theme: THEME })
                                    .catch(() => undefined);
                            }
                            setPreset(DEFAULT_PRESET);
                        }
                    }
                }
                return;
            }
            await tableRef.current.replace(next);
        } catch {
            // schema 变了（某列第一次拿到非 null 值等）：重建表，保留 viewer 的配置
            const table = await client.table(next);
            tableRef.current = table;
            if (viewer !== null) {
                const config = await viewer.save().catch(() => undefined);
                await viewer.load(table);
                if (config !== undefined) await viewer.restore(config).catch(() => undefined);
            }
        }
    }, []);

    /** 切预设（点工具栏按钮；首次打开没有存档配置时也走它） */
    const applyPreset = useCallback(async (id: string): Promise<void> => {
        const viewer = viewerRef.current;
        const found = PRESETS.find((item) => item.id === id);
        if (viewer === null || found === undefined) return;
        try {
            await viewer.restore({ ...found.config, theme: THEME });
            setPreset(id);
            setError(null);
        } catch (e: unknown) {
            setError(errorText(e));
        }
    }, []);

    // 挂载一次：注册模块 + 建 `<perspective-viewer>` + 恢复配置 / 默认预设 + 监听点击钻取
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
                // 主题：图表插件从主题 css 里读 --d3fc-series 等颜色变量（没主题就切图表插件直接报错）
                viewer.setAttribute("theme", THEME);
                viewer.style.display = "block";
                viewer.style.width = "100%";
                viewer.style.height = "100%";
                viewer.style.minHeight = "220px";
                host.replaceChildren(viewer);
                viewerRef.current = viewer;
                viewer.addEventListener("perspective-click", (event: Event) => {
                    const detail = (event as CustomEvent<{ row?: unknown }>).detail;
                    const row = detail?.row;
                    if (row !== null && typeof row === "object" && !Array.isArray(row)) {
                        setDrill(row as Record<string, unknown>);
                    }
                });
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
                // 首张表还没 load（列名还不在 schema 里）：先记住要恢复/要上的配置，
                // 等 pushRows 第一次 viewer.load(table) 之后才 restore（否则 group_by/columns 会被忽略）。
                let pending: { config: Record<string, unknown>; presetId: string } | null = null;
                try {
                    const saved = localStorage.getItem(CONFIG_KEY);
                    if (saved !== null) {
                        const config = JSON.parse(saved) as Record<string, unknown>;
                        pending = { config: { ...config, theme: THEME }, presetId: "custom" };
                    }
                } catch {
                    localStorage.removeItem(CONFIG_KEY);
                }
                if (pending === null) {
                    const initial = PRESETS.find((item) => item.id === DEFAULT_PRESET);
                    if (initial !== undefined) {
                        pending = { config: { ...initial.config, theme: THEME }, presetId: DEFAULT_PRESET };
                    }
                }
                pendingConfigRef.current = pending;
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
                const snap: EventsSnapshot = await props.ctx.client.events.rows({ windowMin });
                if (cancelled) return;
                setMeta({ at: snap.at, count: snap.rows.length, sources: snap.sources, truncated: snap.truncated });
                setRows([...snap.rows]);
                setError(null);
                await pushRows(snap.rows);
            } catch (e: unknown) {
                if (!cancelled) setError(errorText(e));
            }
        };
        void fetchOnce();
        if (!auto) {
            return () => {
                cancelled = true;
            };
        }
        const timer = setInterval(() => void fetchOnce(), 2000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [props.ctx.client, windowMin, auto, pushRows]);

    /** 窗口内总量（摘要条：让人一眼看到花费 / token / 慢项） */
    const totals = useMemo(() => {
        let cost = 0;
        let inputTokens = 0;
        let outputTokens = 0;
        let llm = 0;
        let tool = 0;
        let slowest: ActivityRow | undefined;
        for (const row of rows) {
            if (row.cost !== null) cost += row.cost;
            if (row.inputTokens !== null) inputTokens += row.inputTokens;
            if (row.outputTokens !== null) outputTokens += row.outputTokens;
            if (row.kind === "llm") llm += 1;
            if (row.kind === "tool") tool += 1;
            // 最慢项跳过 turn/step 容器 span（它们的时长是子步之和，看不出可行动的点）
            if (row.kind !== "turn" && row.kind !== "step") {
                if (slowest === undefined || row.durationMs > slowest.durationMs) slowest = row;
            }
        }
        return { cost, inputTokens, outputTokens, llm, tool, slowest };
    }, [rows]);

    /** 点开的行 → 匹配的行 + 同 trace 的 span 序列（钻取面板） */
    const drilled = useMemo(() => {
        if (drill === null) return null;
        const dims = dimValuesOf(drill);
        const matched = rows.filter((row) =>
            dims.every(([key, value]) => {
                const raw: unknown = row[key as keyof ActivityRow];
                return raw === value;
            }),
        );
        const traceId = typeof drill["traceId"] === "string" ? drill["traceId"] : null;
        const traceRows =
            traceId === null
                ? []
                : rows.filter((row) => row.traceId === traceId).sort((a, b) => a.ts - b.ts);
        const cost = matched.reduce((sum, row) => sum + (row.cost ?? 0), 0);
        const inputTokens = matched.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0);
        const outputTokens = matched.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0);
        const slowest = matched
            .filter((row) => row.kind !== "turn" && row.kind !== "step")
            .sort((a, b) => b.durationMs - a.durationMs)
            .slice(0, 5);
        return { dims, matched, traceRows, cost, inputTokens, outputTokens, slowest };
    }, [drill, rows]);

    /** 把钻取的维度作为 filter 套到当前视图上 */
    const filterToDrill = useCallback(async (): Promise<void> => {
        const viewer = viewerRef.current;
        if (viewer === null || drill === null) return;
        const dims = dimValuesOf(drill);
        if (dims.length === 0) return;
        try {
            const current = (await viewer.save()) as Record<string, unknown>;
            await viewer.restore({
                ...current,
                filter: dims,
                theme: THEME,
            });
            setPreset("custom");
            setError(null);
        } catch (e: unknown) {
            setError(errorText(e));
        }
    }, [drill]);

    /** 清掉视图 filter（钻取后的「返回」） */
    const clearFilter = useCallback(async (): Promise<void> => {
        const viewer = viewerRef.current;
        if (viewer === null) return;
        try {
            const current = (await viewer.save()) as Record<string, unknown>;
            await viewer.restore({ ...current, filter: [], theme: THEME });
            setError(null);
        } catch (e: unknown) {
            setError(errorText(e));
        }
    }, []);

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
            <div className="flex flex-wrap items-center gap-1 px-1">
                <button
                    type="button"
                    onClick={() => setMode("perspective")}
                    className={`rounded border px-1.5 py-0.5 text-[11px] ${
                        mode === "perspective"
                            ? "border-primary bg-primary/10 text-on-surface"
                            : "border-outline text-muted-foreground hover:text-on-surface"
                    }`}
                >
                    Perspective 透视
                </button>
                <button
                    type="button"
                    onClick={() => setMode("views")}
                    className={`rounded border px-1.5 py-0.5 text-[11px] ${
                        mode === "views"
                            ? "border-primary bg-primary/10 text-on-surface"
                            : "border-outline text-muted-foreground hover:text-on-surface"
                    }`}
                >
                    分析视图（金融式时序）
                </button>
                {mode === "perspective"
                    ? PRESETS.map((item) => (
                    <button
                        key={item.id}
                        type="button"
                        onClick={() => void applyPreset(item.id)}
                        className={`rounded border px-1.5 py-0.5 text-[11px] ${
                            preset === item.id
                                ? "border-primary bg-primary/10 text-on-surface"
                                : "border-outline text-muted-foreground hover:text-on-surface"
                        }`}
                    >
                        {item.label}
                    </button>
                ))
                    : null}
                <button
                    type="button"
                    onClick={() => void clearFilter()}
                    className="rounded border border-outline px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-on-surface"
                >
                    清过滤
                </button>
                <span className="ml-auto text-muted-foreground">
                    花费 {money(totals.cost)} · 输入 {totals.inputTokens.toLocaleString()} tok · 输出{" "}
                    {totals.outputTokens.toLocaleString()} tok · llm {String(totals.llm)} · 工具{" "}
                    {String(totals.tool)}
                    {totals.slowest === undefined
                        ? ""
                        : ` · 最慢 ${totals.slowest.kind} ${String(Math.round(totals.slowest.durationMs))}ms`}
                </span>
            </div>
            <div className="flex min-h-0 flex-1 gap-1">
                <div
                    ref={hostRef}
                    className={
                        mode === "perspective"
                            ? "min-h-0 min-w-0 flex-1 overflow-hidden rounded border border-outline/60"
                            : "hidden"
                    }
                />
                {mode === "views" ? (
                    <div className="min-h-0 min-w-0 flex-1 overflow-hidden rounded border border-outline/60 p-1">
                        <AnalysisViews rows={rows} onDrill={(dim) => setDrill(dim)} />
                    </div>
                ) : null}
                {drilled === null ? null : (
                    <div className="flex w-[330px] min-h-0 flex-col gap-1 overflow-auto rounded border border-outline/60 p-1.5">
                        <div className="flex items-center gap-1">
                            <span className="font-medium">钻取</span>
                            <button
                                type="button"
                                className="ml-auto rounded border border-outline px-1.5 py-0.5 text-[11px]"
                                onClick={() => setDrill(null)}
                            >
                                关闭
                            </button>
                        </div>
                        <div className="flex flex-wrap gap-1">
                            {drilled.dims.map(([key, value]) => (
                                <span key={key} className="rounded bg-surface-high px-1 text-[11px]">
                                    {key}={value.length > 40 ? `${value.slice(0, 40)}…` : value}
                                </span>
                            ))}
                        </div>
                        <div className="text-muted-foreground">
                            命中 {String(drilled.matched.length)} 行 · 花费 {money(drilled.cost)} · 输入{" "}
                            {drilled.inputTokens.toLocaleString()} / 输出 {drilled.outputTokens.toLocaleString()} tok
                        </div>
                        <div className="flex gap-1">
                            <button
                                type="button"
                                onClick={() => void filterToDrill()}
                                className="rounded border border-outline px-1.5 py-0.5 text-[11px]"
                            >
                                视图只看这些维度
                            </button>
                            <button
                                type="button"
                                onClick={() => void clearFilter()}
                                className="rounded border border-outline px-1.5 py-0.5 text-[11px]"
                            >
                                清过滤
                            </button>
                        </div>
                        {drilled.traceRows.length > 0 ? (
                            <div>
                                <div className="font-medium">同 trace（{String(drilled.traceRows.length)} 个 span）</div>
                                <div className="max-h-40 overflow-auto">
                                    {drilled.traceRows.map((row) => (
                                        <div key={`${row.traceId}:${row.spanId}`} className="tabular-nums">
                                            {row.minute} {row.kind} {row.span} · {String(Math.round(row.durationMs))}ms
                                            {row.cost === null ? "" : ` · ${money(row.cost)}`}
                                            {row.brief === null ? "" : ` · ${row.brief}`}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        ) : null}
                        <div>
                            <div className="font-medium">最慢几条</div>
                            {drilled.slowest.map((row) => (
                                <div key={`${row.traceId}:${row.spanId}:slow`} className="truncate tabular-nums">
                                    {row.kind} {row.span} {String(Math.round(row.durationMs))}ms
                                    {row.brief === null ? "" : ` · ${row.brief}`}
                                </div>
                            ))}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
