/**
 * activity-views.tsx —— 「运转」页的**金融式时序分析视图集**（u34/u35）。
 *
 * 用户 2026-12-18：「我需要时序比较的图示，像分析金融一样分析花费/token 的各种比较找出其中的可能的问题，
 * 请给出各种常见业界分析方法论范例形成不同的 view」。
 *
 * 八个业界常见方法论（每条 = 一个 view，都从同一份 span 行（`ActivityRow`）现算）：
 *   1. 趋势·均线·异常带 —— 分钟值 + MA(5) + 标准差带上界；|z|>2 的柱子标红（找突增/异常分钟）
 *   2. 累计花费·burn rate —— 累计曲线 + 线性趋势（斜率 = $/min → 预计每小时花多少）
 *   3. 环比（period-over-period）—— 前半段 vs 后半段，按实例对比（找变贵/变便宜的实例）
 *   4. 成本构成（堆叠）—— 每分钟按 model 堆叠（看是哪条 model 把花费顶起来的）
 *   5. Pareto 80/20 —— 按 model 排名 + 累计占比曲线（看少数 model 是否吃了 80% 花费）
 *   6. 分位（P50/P90/P99）—— llm 按 model 的时长分位（找长尾慢 model）
 *   7. 性价比 —— 每 1M token 花费（cost per Mtok）按 model（找贵但没效果/便宜的 model）
 *   8. 散点相关 —— inputTokens × durationMs（llm；看 token 涨是不是耗时跟着涨 / 离群点）
 *
 * 点击图表元素 → `onDrill(维度)`（分钟 / model / instance），复用 activity.tsx 的钻取面板。
 */

import { useMemo, useState } from "react";
import {
    Area,
    AreaChart,
    Bar,
    BarChart,
    CartesianGrid,
    Cell,
    ComposedChart,
    Legend,
    Line,
    ResponsiveContainer,
    Scatter,
    ScatterChart,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";

import type { ActivityRow } from "@diy-agent/dev-core/shared";

const COLORS = ["#465d91", "#0b8043", "#c5221f", "#b06000", "#725572", "#007b83", "#7b1fa2", "#5f6368"];
const AXIS = { fontSize: 9, stroke: "var(--md-sys-color-on-surface-variant)" } as const;
const TOOLTIP_STYLE = {
    fontSize: 10,
    background: "var(--md-sys-color-surface-container-high)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    color: "var(--md-sys-color-on-surface)",
} as const;
const GRID = { stroke: "var(--md-sys-color-outline-variant)", strokeDasharray: "2 3", vertical: false } as const;

type Metric = "cost" | "tokens" | "duration";
const METRIC_LABEL: Record<Metric, string> = { cost: "花费($)", tokens: "tokens", duration: "耗时(ms)" };

function metricOf(row: ActivityRow, metric: Metric): number {
    if (metric === "cost") return row.cost ?? 0;
    if (metric === "tokens") return (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
    return row.durationMs;
}

function hourMinute(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function minuteKey(ts: number): number {
    return Math.floor(ts / 60_000) * 60_000;
}

function fmt(value: number, metric: Metric): string {
    if (metric === "cost") return `$${value.toFixed(4)}`;
    if (metric === "tokens") return Math.round(value).toLocaleString();
    return `${Math.round(value)}ms`;
}

function percentileOf(sorted: readonly number[], p: number): number {
    if (sorted.length === 0) return 0;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index] ?? 0;
}

interface Bucket {
    readonly t: number;
    readonly label: string;
    value: number;
    cost: number;
    tokens: number;
    duration: number;
}

function bucketsOf(rows: readonly ActivityRow[], metric: Metric): Bucket[] {
    const map = new Map<number, Bucket>();
    for (const row of rows) {
        const key = minuteKey(row.ts);
        let bucket = map.get(key);
        if (bucket === undefined) {
            bucket = { t: key, label: hourMinute(key), value: 0, cost: 0, tokens: 0, duration: 0 };
            map.set(key, bucket);
        }
        bucket.cost += row.cost ?? 0;
        bucket.tokens += (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
        bucket.duration += row.durationMs;
        bucket.value = metricOf(row, metric) + (metric === "cost" ? 0 : 0); // placeholder; recomputed below
    }
    const list = [...map.values()].sort((a, b) => a.t - b.t);
    for (const bucket of list) {
        bucket.value = metric === "cost" ? bucket.cost : metric === "tokens" ? bucket.tokens : bucket.duration;
    }
    return list;
}

interface ViewDef {
    readonly id: string;
    readonly label: string;
    readonly method: string;
    readonly hasMetric: boolean;
}
const VIEWS: readonly ViewDef[] = [
    {
        id: "trend",
        label: "趋势·均线·异常带",
        method: "移动均线 MA(5) + 标准差带上界（μ+2σ）：柱子标红 = |z|>2 的异常分钟（金融里的布林带/异动）。点异常柱看那一分钟谁在花钱。",
        hasMetric: true,
    },
    {
        id: "cumulative",
        label: "累计·burn rate",
        method: "累计曲线 + 线性趋势：斜率就是燃烧速率（$/min → 预计 1h/1天）；突然抬头的拐点 = 成本加速。",
        hasMetric: true,
    },
    {
        id: "period",
        label: "环比（前半 vs 后半）",
        method: "区间对折：上半段时间 vs 下半段时间，按实例比（找变贵/变便宜的实例）。紫=前半 蓝=后半。",
        hasMetric: true,
    },
    {
        id: "stack",
        label: "构成堆叠·按 model",
        method: "每分钟按 model 堆叠（Top4 + 其他）：尖峰归因到具体 model；堆叠里突然粗起来的那条就是主因。",
        hasMetric: true,
    },
    {
        id: "pareto",
        label: "Pareto 80/20",
        method: "按 model 花费降序排名 + 累计占比曲线（右轴）：80% 线划出来看是否少数 model 吃掉大部分成本。",
        hasMetric: true,
    },
    {
        id: "percentile",
        label: "分位 P50/P90/P99",
        method: "llm 请求按 model 的 durationMs 分位：P99 远高于 P50 = 长尾慢（单条慢请求/上下文大）——找离群槽洞。",
        hasMetric: false,
    },
    {
        id: "efficiency",
        label: "性价比·$/Mtok",
        method: "每 1M token 花费（cost / tokens × 1e6）按 model：贵且慢/便宜的对比；偏高说明上下文浪费或贵模型滥用。",
        hasMetric: false,
    },
    {
        id: "scatter",
        label: "散点·token×耗时",
        method: "llm 请求的 inputTokens × durationMs 散点（按 model 上色）：看 token 增长与耗时相关性 / 离群点（金融里的相关分析）。",
        hasMetric: false,
    },
];

export function AnalysisViews(props: {
    rows: readonly ActivityRow[];
    onDrill: (dim: Record<string, string>) => void;
}): React.JSX.Element {
    const { rows, onDrill } = props;
    const [viewId, setViewId] = useState<string>("trend");
    const [metric, setMetric] = useState<Metric>("cost");
    const view = VIEWS.find((item) => item.id === viewId) ?? VIEWS[0]!;

    const buckets = useMemo(() => bucketsOf(rows, metric), [rows, metric]);

    /** 趋势视图：值 + MA5 + 带宽 + z 异常 */
    const trendData = useMemo(() => {
        const out: Array<{ label: string; value: number; ma: number; band: number; anomaly: boolean }> = [];
        for (let index = 0; index < buckets.length; index += 1) {
            const window = buckets.slice(Math.max(0, index - 4), index + 1).map((b) => b.value);
            const mean = window.reduce((sum, x) => sum + x, 0) / window.length;
            const variance = window.reduce((sum, x) => sum + (x - mean) ** 2, 0) / window.length;
            const std = Math.sqrt(variance);
            const value = buckets[index]!.value;
            const anomaly = window.length >= 3 && std > 0 && value > mean + 2 * std;
            out.push({
                label: buckets[index]!.label,
                value,
                ma: mean,
                band: mean + 2 * std,
                anomaly,
            });
        }
        return out;
    }, [buckets]);

    /** 累计 + 线性趋势 */
    const cumulative = useMemo(() => {
        let sum = 0;
        const out: Array<{ label: string; cumulative: number; trend: number }> = [];
        for (const bucket of buckets) {
            sum += bucket.value;
            out.push({ label: bucket.label, cumulative: sum, trend: 0 });
        }
        const n = out.length;
        if (n >= 2) {
            const xs = out.map((_, i) => i);
            const meanX = (n - 1) / 2;
            const meanY = sum / n;
            let num = 0;
            let den = 0;
            for (let i = 0; i < n; i += 1) {
                num += (xs[i]! - meanX) * (out[i]!.cumulative - meanY);
                den += (xs[i]! - meanX) ** 2;
            }
            const slope = den === 0 ? 0 : num / den;
            const intercept = meanY - slope * meanX;
            for (let i = 0; i < n; i += 1) out[i]!.trend = intercept + slope * i;
        }
        return { rows: out, total: sum };
    }, [buckets]);

    /** 环比：前半 vs 后半（按 instance） */
    const periodData = useMemo(() => {
        if (rows.length === 0) return [] as Array<{ name: string; prev: number; recent: number }>;
        const times = rows.map((r) => r.ts).sort((a, b) => a - b);
        const mid = times[Math.floor(times.length / 2)] ?? Number.MAX_SAFE_INTEGER;
        const map = new Map<string, { prev: number; recent: number }>();
        for (const row of rows) {
            const key = row.instance;
            const entry = map.get(key) ?? { prev: 0, recent: 0 };
            const v = metricOf(row, metric);
            if (row.ts < mid) entry.prev += v;
            else entry.recent += v;
            map.set(key, entry);
        }
        return [...map.entries()]
            .map(([name, v]) => ({ name, prev: v.prev, recent: v.recent }))
            .sort((a, b) => b.recent - a.recent);
    }, [rows, metric]);

    /** 构成堆叠：每分钟按 model */
    const stack = useMemo(() => {
        const byModel = new Map<string, number>();
        for (const row of rows) {
            const key = row.model ?? row.kind;
            byModel.set(key, (byModel.get(key) ?? 0) + metricOf(row, metric));
        }
        const top = [...byModel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name]) => name);
        const keys = [...top, ...(byModel.size > top.length ? ["其他"] : [])];
        const out: Array<Record<string, number | string>> = [];
        for (const bucket of buckets) {
            out.push({ label: bucket.label });
        }
        for (const row of rows) {
            const key = minuteKey(row.ts);
            const index = buckets.findIndex((b) => b.t === key);
            if (index < 0) continue;
            const name = row.model ?? row.kind;
            const column = top.includes(name) ? name : "其他";
            const target = out[index]!;
            target[column] = ((target[column] as number | undefined) ?? 0) + metricOf(row, metric);
        }
        return { rows: out, keys };
    }, [rows, buckets, metric]);

    /** Pareto：按 model 排名 + 累计占比 */
    const pareto = useMemo(() => {
        const map = new Map<string, number>();
        for (const row of rows) {
            const key = row.model ?? "(no model)";
            map.set(key, (map.get(key) ?? 0) + metricOf(row, metric));
        }
        const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
        const total = sorted.reduce((sum, [, v]) => sum + v, 0);
        let acc = 0;
        return sorted.map(([name, value]) => {
            acc += value;
            return { name, value, cumPct: total === 0 ? 0 : (acc / total) * 100 };
        });
    }, [rows, metric]);

    /** 分位：llm 按 model 的 durationMs p50/p90/p99 */
    const percentiles = useMemo(() => {
        const map = new Map<string, number[]>();
        for (const row of rows) {
            if (row.kind !== "llm") continue;
            const key = row.model ?? "(no model)";
            const list = map.get(key) ?? [];
            list.push(row.durationMs);
            map.set(key, list);
        }
        return [...map.entries()]
            .map(([name, list]) => {
                const sorted = [...list].sort((a, b) => a - b);
                return {
                    name,
                    p50: Math.round(percentileOf(sorted, 50)),
                    p90: Math.round(percentileOf(sorted, 90)),
                    p99: Math.round(percentileOf(sorted, 99)),
                    n: sorted.length,
                };
            })
            .sort((a, b) => b.p99 - a.p99);
    }, [rows]);

    /** 性价比：每 1M token 花费（按 model） */
    const efficiency = useMemo(() => {
        const map = new Map<string, { cost: number; tokens: number; n: number }>();
        for (const row of rows) {
            if (row.kind !== "llm") continue;
            const key = row.model ?? "(no model)";
            const entry = map.get(key) ?? { cost: 0, tokens: 0, n: 0 };
            entry.cost += row.cost ?? 0;
            entry.tokens += (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
            entry.n += 1;
            map.set(key, entry);
        }
        return [...map.entries()]
            .map(([name, v]) => ({
                name,
                costPerMtok: v.tokens === 0 ? 0 : (v.cost / v.tokens) * 1_000_000,
                costPerReq: v.n === 0 ? 0 : v.cost / v.n,
                n: v.n,
            }))
            .sort((a, b) => b.costPerMtok - a.costPerMtok);
    }, [rows]);

    /** 散点：llm 的 inputTokens × durationMs（按 model 上色） */
    const scatter = useMemo(() => {
        const byModel = new Map<string, Array<{ x: number; y: number }>>();
        for (const row of rows) {
            if (row.kind !== "llm" || row.inputTokens === null) continue;
            const key = row.model ?? "(no model)";
            const list = byModel.get(key) ?? [];
            list.push({ x: row.inputTokens, y: Math.round(row.durationMs) });
            byModel.set(key, list);
        }
        return [...byModel.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 6);
    }, [rows]);

    const clickDim = (dim: Record<string, string>): void => {
        onDrill(dim);
    };

    return (
        <div className="flex h-full min-h-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1">
                {VIEWS.map((item) => (
                    <button
                        key={item.id}
                        type="button"
                        onClick={() => setViewId(item.id)}
                        className={`rounded border px-1.5 py-0.5 text-[11px] ${
                            viewId === item.id
                                ? "border-primary bg-primary/10 text-on-surface"
                                : "border-outline text-muted-foreground hover:text-on-surface"
                        }`}
                    >
                        {item.label}
                    </button>
                ))}
                {view.hasMetric ? (
                    <label className="ml-auto flex items-center gap-1 text-muted-foreground">
                        度量
                        <select
                            className="rounded border border-outline bg-surface px-1 py-0.5 text-[11px]"
                            value={metric}
                            onChange={(event) => setMetric(event.target.value as Metric)}
                        >
                            {(Object.keys(METRIC_LABEL) as Metric[]).map((m) => (
                                <option key={m} value={m}>
                                    {METRIC_LABEL[m]}
                                </option>
                            ))}
                        </select>
                    </label>
                ) : null}
            </div>
            <div className="px-1 text-[11px] text-muted-foreground">{view.method}</div>
            <div className="min-h-0 flex-1 rounded border border-outline/60 p-1">
                {view.id === "trend" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <ComposedChart data={trendData} margin={{ top: 4, right: 8, bottom: 0, left: -14 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="label" {...AXIS} tickLine={false} minTickGap={20} />
                            <YAxis {...AXIS} tickLine={false} axisLine={false} width={48} />
                            <Tooltip
                                contentStyle={TOOLTIP_STYLE}
                                formatter={(value: unknown, name: unknown) => [fmt(Number(value), metric), String(name)]}
                            />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            <Bar
                                dataKey="value"
                                name="分钟值"
                                isAnimationActive={false}
                                onClick={(data: unknown) => {
                                    const label = (data as { label?: string } | null)?.label;
                                    if (label !== undefined) clickDim({ minute: label });
                                }}
                            >
                                {trendData.map((item, index) => (
                                    <Cell key={`bar-${String(index)}`} fill={item.anomaly ? "#c5221f" : COLORS[0]} />
                                ))}
                            </Bar>
                            <Line type="monotone" dataKey="ma" name="MA(5)" stroke="#b06000" strokeWidth={1.2} dot={false} isAnimationActive={false} />
                            <Line type="monotone" dataKey="band" name="μ+2σ" stroke="#c5221f" strokeDasharray="3 3" strokeWidth={1} dot={false} isAnimationActive={false} />
                        </ComposedChart>
                    </ResponsiveContainer>
                ) : view.id === "cumulative" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={cumulative.rows} margin={{ top: 4, right: 8, bottom: 0, left: -10 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="label" {...AXIS} tickLine={false} minTickGap={20} />
                            <YAxis {...AXIS} tickLine={false} axisLine={false} width={52} />
                            <Tooltip
                                contentStyle={TOOLTIP_STYLE}
                                formatter={(value: unknown, name: unknown) => [fmt(Number(value), metric), String(name)]}
                            />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            <Area type="monotone" dataKey="cumulative" name="累计" stroke={COLORS[0]} fill={COLORS[0]} fillOpacity={0.25} strokeWidth={1.4} dot={false} isAnimationActive={false} />
                            <Line type="monotone" dataKey="trend" name="线性趋势" stroke="#b06000" strokeDasharray="3 3" strokeWidth={1} dot={false} isAnimationActive={false} />
                        </AreaChart>
                    </ResponsiveContainer>
                ) : view.id === "period" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={periodData} margin={{ top: 4, right: 8, bottom: 0, left: -14 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="name" {...AXIS} tickLine={false} interval={0} />
                            <YAxis {...AXIS} tickLine={false} axisLine={false} width={52} />
                            <Tooltip contentStyle={TOOLTIP_STYLE} />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            <Bar dataKey="prev" name="前半" fill="#725572" isAnimationActive={false} onClick={(d: unknown) => {
                                const name = (d as { name?: string } | null)?.name;
                                if (name !== undefined) clickDim({ instance: name });
                            }} />
                            <Bar dataKey="recent" name="后半" fill={COLORS[0]} isAnimationActive={false} onClick={(d: unknown) => {
                                const name = (d as { name?: string } | null)?.name;
                                if (name !== undefined) clickDim({ instance: name });
                            }} />
                        </BarChart>
                    </ResponsiveContainer>
                ) : view.id === "stack" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={stack.rows} margin={{ top: 4, right: 8, bottom: 0, left: -14 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="label" {...AXIS} tickLine={false} minTickGap={20} />
                            <YAxis {...AXIS} tickLine={false} axisLine={false} width={52} />
                            <Tooltip contentStyle={TOOLTIP_STYLE} />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            {stack.keys.map((key, index) => (
                                <Bar
                                    key={key}
                                    dataKey={key}
                                    name={key}
                                    stackId="m"
                                    fill={COLORS[index % COLORS.length]}
                                    isAnimationActive={false}
                                    onClick={(d: unknown) => {
                                        const label = (d as { label?: string } | null)?.label;
                                        if (label !== undefined) clickDim({ minute: label });
                                    }}
                                />
                            ))}
                        </BarChart>
                    </ResponsiveContainer>
                ) : view.id === "pareto" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <ComposedChart data={pareto} margin={{ top: 4, right: 8, bottom: 0, left: -14 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="name" {...AXIS} tickLine={false} interval={0} />
                            <YAxis yAxisId="left" {...AXIS} tickLine={false} axisLine={false} width={52} />
                            <YAxis yAxisId="right" orientation="right" domain={[0, 100]} {...AXIS} tickLine={false} axisLine={false} width={34} />
                            <Tooltip contentStyle={TOOLTIP_STYLE} />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            <Bar yAxisId="left" dataKey="value" name={METRIC_LABEL[metric]} fill={COLORS[0]} isAnimationActive={false} onClick={(d: unknown) => {
                                const name = (d as { name?: string } | null)?.name;
                                if (name !== undefined && name !== "(no model)") clickDim({ model: name });
                            }} />
                            <Line yAxisId="right" type="monotone" dataKey="cumPct" name="累计%" stroke="#c5221f" strokeWidth={1.2} dot={false} isAnimationActive={false} />
                        </ComposedChart>
                    </ResponsiveContainer>
                ) : view.id === "percentile" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={percentiles} margin={{ top: 4, right: 8, bottom: 0, left: -14 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="name" {...AXIS} tickLine={false} interval={0} />
                            <YAxis {...AXIS} tickLine={false} axisLine={false} width={52} />
                            <Tooltip contentStyle={TOOLTIP_STYLE} />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            <Bar dataKey="p50" name="P50" fill={COLORS[1]} isAnimationActive={false} onClick={(d: unknown) => {
                                const name = (d as { name?: string } | null)?.name;
                                if (name !== undefined) clickDim({ model: name });
                            }} />
                            <Bar dataKey="p90" name="P90" fill={COLORS[3]} isAnimationActive={false} />
                            <Bar dataKey="p99" name="P99" fill="#c5221f" isAnimationActive={false} />
                        </BarChart>
                    </ResponsiveContainer>
                ) : view.id === "efficiency" ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={efficiency} margin={{ top: 4, right: 8, bottom: 0, left: -10 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis dataKey="name" {...AXIS} tickLine={false} interval={0} />
                            <YAxis {...AXIS} tickLine={false} axisLine={false} width={56} />
                            <Tooltip
                                contentStyle={TOOLTIP_STYLE}
                                formatter={(value: unknown) => `$${Number(value).toFixed(2)}/Mtok`}
                            />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            <Bar dataKey="costPerMtok" name="$/Mtok" fill={COLORS[2]} isAnimationActive={false} onClick={(d: unknown) => {
                                const name = (d as { name?: string } | null)?.name;
                                if (name !== undefined) clickDim({ model: name });
                            }} />
                        </BarChart>
                    </ResponsiveContainer>
                ) : (
                    <ResponsiveContainer width="100%" height="100%">
                        <ScatterChart margin={{ top: 4, right: 8, bottom: 0, left: -14 }}>
                            <CartesianGrid {...GRID} />
                            <XAxis type="number" dataKey="x" name="inputTokens" {...AXIS} tickLine={false} tickFormatter={(v: number) => `${Math.round(v / 1000)}k`} />
                            <YAxis type="number" dataKey="y" name="durationMs" {...AXIS} tickLine={false} axisLine={false} width={52} />
                            <Tooltip contentStyle={TOOLTIP_STYLE} />
                            <Legend wrapperStyle={{ fontSize: 10 }} />
                            {scatter.map(([model, points], index) => (
                                <Scatter key={model} name={model} data={points} fill={COLORS[index % COLORS.length]} isAnimationActive={false} />
                            ))}
                        </ScatterChart>
                    </ResponsiveContainer>
                )}
            </div>
            {view.id === "cumulative" && buckets.length >= 2 ? (
                <div className="px-1 text-[11px] text-muted-foreground">
                    窗口合计 {fmt(cumulative.total, metric)} · 平均速率{" "}
                    {fmt(cumulative.total / Math.max(1, buckets.length), metric)}/min
                </div>
            ) : null}
        </div>
    );
}
