/**
 * metrics-charts.tsx —— 「观测 → 指标」的自绘图表面板（Recharts）。
 *
 * 为什么自己画：vmui 的预定义 dashboard 每个 panel 高度写死 500px（PredefinedPanel.tsx:169）、
 * 布局只能在 JSON 里改（界面无编辑器）——想要矮一点 / 方一点 / 有布局配置，只能自己渲染。
 *
 * 数据源仍是本机 VM（同一份 PromQL）：panel 清单来自 `diy2-overview.json`（dev-core 的
 * overviewPanels 读它并按实例过滤），查询走 `metrics.query`（主进程代理，vmui 同一条 API）。
 *
 * 布局配置（都能在界面里改）：列数、panel 高度、时间范围、实例（全部 / 单个抓取目标）。
 */
import { useEffect, useMemo, useState } from "react";
import {
    CartesianGrid,
    Line,
    LineChart,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";
import type { MetricsPanels, MetricsStatus } from "@diy-agent/dev-core/shared";
import { BTN, Card, type UiContext } from "./app.js";

/** VM 的 query_range 回包（只用到的部分） */
interface VmQueryResult {
    status?: string;
    error?: string;
    data?: {
        resultType?: string;
        result?: Array<{ metric?: Record<string, string>; values?: Array<[number, string]> }>;
    };
}

interface ChartSeries {
    readonly key: string;
    readonly name: string;
    readonly points: ReadonlyArray<readonly [number, number]>;
}

const RANGES = [
    { id: "5m", label: "5 分钟", seconds: 300 },
    { id: "15m", label: "15 分钟", seconds: 900 },
    { id: "30m", label: "30 分钟", seconds: 1800 },
    { id: "1h", label: "1 小时", seconds: 3600 },
    { id: "6h", label: "6 小时", seconds: 6 * 3600 },
] as const;

const COLORS = ["#465d91", "#0b8043", "#c5221f", "#b06000", "#725572", "#007b83", "#7b1fa2", "#5f6368"];

/** series 的显示名：instance 压成端口 + 区分维度的标签值（verdict / route / method / op…） */
function seriesName(metric: Record<string, string> | undefined, index: number): string {
    if (metric === undefined) return `#${String(index + 1)}`;
    const parts: string[] = [];
    const inst = (metric["instance"] ?? "").replace(/^.*:/, "");
    if (inst !== "") parts.push(inst);
    for (const key of ["verdict", "http_route", "rpc_method", "op", "status", "le"]) {
        if (metric[key] !== undefined && metric[key] !== "") parts.push(metric[key]);
    }
    if (parts.length > 0) return parts.join(" ");
    return metric["__name__"] ?? `#${String(index + 1)}`;
}

function timeText(t: number): string {
    return new Date(t).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

/** 把多条 series 的 (t, v) 并成 Recharts 要的行数组：`{ t, [key]: v }` */
function rowsOf(series: readonly ChartSeries[]): Array<Record<string, number>> {
    const rows = new Map<number, Record<string, number>>();
    for (const s of series) {
        for (const [t, v] of s.points) {
            const ms = Math.round(t * 1000);
            let row = rows.get(ms);
            if (row === undefined) {
                row = { t: ms };
                rows.set(ms, row);
            }
            row[s.key] = v;
        }
    }
    return [...rows.values()].sort((a, b) => (a["t"] ?? 0) - (b["t"] ?? 0));
}

function PanelChart(props: {
    title: string;
    series: readonly ChartSeries[];
    height: number;
    error: string | null;
}) {
    const rows = useMemo(() => rowsOf(props.series), [props.series]);
    return (
        <div className="flex min-w-0 flex-col rounded-md border border-outline/40 bg-surface-low p-1">
            <div className="truncate px-1 text-[10px] text-on-surface-variant" title={props.title}>
                {props.title}
            </div>
            {props.error !== null ? (
                <div className="px-1 text-[10px] text-error">{props.error}</div>
            ) : props.series.length === 0 ? (
                <div className="flex items-center justify-center text-[10px] text-on-surface-variant" style={{ height: props.height }}>
                    暂无数据
                </div>
            ) : (
                <div style={{ height: props.height }}>
                    <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={rows} margin={{ top: 4, right: 6, bottom: 0, left: -18 }}>
                            <CartesianGrid
                                stroke="var(--md-sys-color-outline-variant)"
                                strokeDasharray="2 3"
                                vertical={false}
                            />
                            <XAxis
                                dataKey="t"
                                fontSize={9}
                                tickLine={false}
                                minTickGap={30}
                                tickFormatter={(v: number) => timeText(v)}
                                stroke="var(--md-sys-color-on-surface-variant)"
                            />
                            <YAxis
                                fontSize={9}
                                width={40}
                                tickLine={false}
                                axisLine={false}
                                stroke="var(--md-sys-color-on-surface-variant)"
                            />
                            <Tooltip
                                contentStyle={{
                                    fontSize: 10,
                                    background: "var(--md-sys-color-surface-container-high)",
                                    border: "1px solid var(--md-sys-color-outline-variant)",
                                    color: "var(--md-sys-color-on-surface)",
                                }}
                                labelFormatter={(v) => new Date(Number(v)).toLocaleTimeString("zh-CN", { hour12: false })}
                            />
                            {props.series.map((s, i) => (
                                <Line
                                    key={s.key}
                                    type="monotone"
                                    dataKey={s.key}
                                    name={s.name}
                                    stroke={COLORS[i % COLORS.length]}
                                    strokeWidth={1.2}
                                    dot={false}
                                    isAnimationActive={false}
                                    connectNulls
                                />
                            ))}
                        </LineChart>
                    </ResponsiveContainer>
                </div>
            )}
        </div>
    );
}

const SELECT =
    "rounded-md border border-outline bg-surface px-1 py-[1px] text-[11px] text-on-surface";

export function MetricsCharts(props: { ctx: UiContext; status: MetricsStatus }) {
    const { ctx, status } = props;
    const [rangeId, setRangeId] = useState<string>("30m");
    const [port, setPort] = useState<number | null>(null);
    const [cols, setCols] = useState(4);
    const [height, setHeight] = useState(140);
    const [panels, setPanels] = useState<MetricsPanels | null>(null);
    const [series, setSeries] = useState<readonly (readonly ChartSeries[])[]>([]);
    const [errors, setErrors] = useState<Readonly<Record<number, string>>>({});
    const [tick, setTick] = useState(0);
    const [loading, setLoading] = useState(false);

    // panel 清单（换实例时重新取：exprs 带实例 matcher）
    useEffect(() => {
        let alive = true;
        void ctx.client.metrics
            .panels(port ?? undefined)
            .then((next) => {
                if (alive) setPanels(next);
            })
            .catch(() => {
                if (alive) setPanels(null);
            });
        return () => {
            alive = false;
        };
    }, [ctx.client, port]);

    // 拉数据：每个 panel 的每条 expr 一次 query_range
    useEffect(() => {
        if (!status.running || panels === null) return undefined;
        let alive = true;
        const range = RANGES.find((r) => r.id === rangeId) ?? RANGES[2];
        const end = Math.floor(Date.now() / 1000);
        const start = end - range.seconds;
        const step = `${String(Math.max(5, Math.round(range.seconds / 60)))}s`;
        setLoading(true);
        void (async () => {
            const nextSeries: Array<readonly ChartSeries[]> = [];
            const nextErrors: Record<number, string> = {};
            for (let p = 0; p < panels.panels.length; p += 1) {
                const panel = panels.panels[p]!;
                const out: ChartSeries[] = [];
                try {
                    for (let i = 0; i < panel.exprs.length; i += 1) {
                        const raw = (await ctx.client.metrics.query({
                            expr: panel.exprs[i]!,
                            start,
                            end,
                            step,
                        })) as VmQueryResult;
                        if (raw.status !== "success") {
                            throw new Error(raw.error ?? "查询失败");
                        }
                        const result = raw.data?.result ?? [];
                        for (let j = 0; j < result.length; j += 1) {
                            const item = result[j]!;
                            const points: Array<readonly [number, number]> = [];
                            for (const pair of item.values ?? []) {
                                const value = Number(pair[1]);
                                if (Number.isFinite(value)) points.push([Number(pair[0]), value]);
                            }
                            out.push({
                                key: `s${String(i)}_${String(j)}`,
                                name: seriesName(item.metric, j),
                                points,
                            });
                        }
                    }
                } catch (e: unknown) {
                    nextErrors[p] = e instanceof Error ? e.message : String(e);
                }
                nextSeries.push(out);
            }
            if (alive) {
                setSeries(nextSeries);
                setErrors(nextErrors);
                setLoading(false);
            }
        })();
        return () => {
            alive = false;
        };
    }, [ctx.client, status.running, panels, rangeId, tick]);

    // 自动刷新（10s）；切走就停
    useEffect(() => {
        const timer = setInterval(() => setTick((n) => n + 1), 10_000);
        return () => clearInterval(timer);
    }, []);

    if (!status.running) {
        return (
            <Card title="图表">
                <div className="text-[11px] text-on-surface-variant">
                    指标库（VictoriaMetrics）没在跑，启动后这里会出现图表。
                </div>
            </Card>
        );
    }

    const total = panels?.panels.length ?? 0;
    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1 text-[11px]">
                <span className="font-medium">图表</span>
                <span className="text-on-surface-variant">{panels?.title ?? "…"}</span>
                <span className="mx-1" />
                <label className="flex items-center gap-1">
                    范围
                    <select className={SELECT} value={rangeId} onChange={(e) => setRangeId(e.target.value)}>
                        {RANGES.map((r) => (
                            <option key={r.id} value={r.id}>
                                {r.label}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="flex items-center gap-1">
                    实例
                    <select
                        className={SELECT}
                        value={port === null ? "" : String(port)}
                        onChange={(e) => setPort(e.target.value === "" ? null : Number(e.target.value))}
                    >
                        <option value="">全部实例</option>
                        {status.targets.map((t) => (
                            <option key={t.port} value={String(t.port)}>
                                {t.name}（:{(t.port)}）
                            </option>
                        ))}
                    </select>
                </label>
                <label className="flex items-center gap-1">
                    列数
                    <select className={SELECT} value={String(cols)} onChange={(e) => setCols(Number(e.target.value))}>
                        {[2, 3, 4, 6].map((n) => (
                            <option key={n} value={String(n)}>
                                {n}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="flex items-center gap-1">
                    高度
                    <select className={SELECT} value={String(height)} onChange={(e) => setHeight(Number(e.target.value))}>
                        {[100, 140, 180, 240].map((n) => (
                            <option key={n} value={String(n)}>
                                {n}px
                            </option>
                        ))}
                    </select>
                </label>
                <button type="button" className={BTN} onClick={() => setTick((n) => n + 1)}>
                    {loading ? "刷新中…" : "刷新"}
                </button>
                <span className="ml-auto text-[10px] text-on-surface-variant">
                    {String(total)} 个面板 · 每 10s 自动刷新
                </span>
            </div>
            {total === 0 ? (
                <div className="text-[11px] text-on-surface-variant">（没有 panel 定义：检查 dashboards 目录）</div>
            ) : (
                <div
                    className="grid gap-2"
                    style={{ gridTemplateColumns: `repeat(${String(cols)}, minmax(0, 1fr))` }}
                >
                    {panels?.panels.map((panel, i) => (
                        <PanelChart
                            key={`${panel.title}-${String(i)}`}
                            title={panel.title}
                            series={series[i] ?? []}
                            height={height}
                            error={errors[i] ?? null}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}
