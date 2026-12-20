/**
 * analysis.tsx —— 「分析」页（u46）：跨 app / 跨实例的高层分析视角（Observable Plot）。
 *
 * 对标主仓 diy2「花费分析」（`pkgs.ts/ui/cost-monitor`）的形态：
 *   时序图（可拖左右边的圈选 + 窗内平移）→ 剖面（构成 / 散点 / 归因流向）→ 行详情。
 * 数据源同「运转」页：`ctx.client.events.rows`（各实例本地 trace jsonl → ActivityRow）。
 *
 * 两个视图（顶部切换）：
 *   · 花费 —— 时序图按实例画每分钟花费 → 选时间窗 → 构成（按 model 柱）/ 散点（输入 tokens × 单次花费）
 *     / 归因流向（provider → model 带宽流）→ 点选到具体行、钻到实例或 model；
 *   · 模型特点 —— 每个 model 的次数 / 花费 / $/Mtok / 输入·输出 tokens / 时长 P50·P90 / 错误 / 实例分布，
 *     点一行钻到该 model。
 *
 * 为什么用 Plot（u47 结论，见 docs/chart-lib-selection.md）：角色与 cost-monitor 相同 —— 要按
 * 像素反算时间轴（`svg.scale("x").invert`）写 brush，要现成的分箱 / 对数轴 / 直方元素。
 */

import * as Plot from "@observablehq/plot";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ActivityRow, EventsSnapshot } from "@diy-agent/dev-core/shared";
import type { UiContext } from "./app.js";

type PlotScale = { apply(value: unknown): number; invert(value: number): unknown };
type PlotSvg = SVGSVGElement & { scale?: (name: string) => PlotScale | undefined };

const SERIES_COLORS = [
    "#465d91",
    "#0b8043",
    "#c5221f",
    "#b06000",
    "#725572",
    "#007b83",
    "#7b1fa2",
    "#5f6368",
];

function colorAt(index: number): string {
    return SERIES_COLORS[index % SERIES_COLORS.length] ?? "#5f6368";
}

const AXIS_TEXT = "#94a3b8";
const GRID_STROKE = "#3f3f46";

const WINDOW_CHOICES = [15, 30, 60, 240] as const;
const EMPTY_ROWS: readonly ActivityRow[] = [];

// ── 格式化 / 纯函数（导出给测试）────────────────────────────────────────────

export function money(value: number): string {
    return `$${value.toFixed(4)}`;
}

export function num(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
    return String(Math.round(value));
}

export function clockText(ts: number): string {
    return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
}

/** 线性插值分位（sorted 需升序）；空数组回 0 */
export function percentile(sorted: readonly number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const a = sorted[lo] ?? 0;
    const b = sorted[hi] ?? a;
    return a + (b - a) * (idx - lo);
}

export interface MinuteBucket {
    /** 分钟桶起点（epoch ms，按本地分钟对齐） */
    readonly at: number;
    readonly instance: string;
    readonly cost: number;
    readonly n: number;
}

/** 每分钟 × 实例的花费桶（时序图数据） */
export function minuteBuckets(rows: readonly ActivityRow[]): MinuteBucket[] {
    const map = new Map<string, { at: number; instance: string; cost: number; n: number }>();
    for (const row of rows) {
        const at = Math.floor(row.ts / 60_000) * 60_000;
        const key = `${String(at)}|${row.instance}`;
        const cur = map.get(key) ?? { at, instance: row.instance, cost: 0, n: 0 };
        cur.cost += row.cost ?? 0;
        cur.n += 1;
        map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => a.at - b.at || a.instance.localeCompare(b.instance));
}

export interface CostSlice {
    readonly key: string;
    readonly cost: number;
    readonly n: number;
    readonly tokens: number;
}

/** 按某个维度聚合花费（model / instance / provider）；空值归「(未知)」 */
export function costBy(rows: readonly ActivityRow[], field: "model" | "instance" | "provider"): CostSlice[] {
    const map = new Map<string, { cost: number; n: number; tokens: number }>();
    for (const row of rows) {
        const raw = row[field];
        const key = raw === null || raw === "" ? "(未知)" : String(raw);
        const slot = map.get(key) ?? { cost: 0, n: 0, tokens: 0 };
        slot.cost += row.cost ?? 0;
        slot.n += 1;
        slot.tokens += (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
        map.set(key, slot);
    }
    return [...map.entries()]
        .map(([key, slot]) => ({ key, cost: slot.cost, n: slot.n, tokens: slot.tokens }))
        .sort((a, b) => b.cost - a.cost || b.n - a.n);
}

export interface ModelStat {
    readonly model: string;
    readonly provider: string | null;
    readonly n: number;
    readonly cost: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    /** 每 1M token 的花费（cost ÷ 总 token × 1e6）；没有 token 时为 null */
    readonly usdPerMtok: number | null;
    readonly p50: number;
    readonly p90: number;
    readonly errors: number;
    /** 实例分布（按次数降序） */
    readonly instances: readonly (readonly [string, number])[];
}

/** llm 行按 model 汇总（「模型特点」表的数据） */
export function modelStats(rows: readonly ActivityRow[]): ModelStat[] {
    const groups = new Map<string, ActivityRow[]>();
    for (const row of rows) {
        const model = row.model;
        if (row.kind !== "llm" || model === null) continue;
        const list = groups.get(model) ?? [];
        list.push(row);
        groups.set(model, list);
    }
    const out: ModelStat[] = [];
    for (const [model, list] of groups) {
        let cost = 0;
        let inputTokens = 0;
        let outputTokens = 0;
        let errors = 0;
        const durations: number[] = [];
        const inst = new Map<string, number>();
        for (const row of list) {
            cost += row.cost ?? 0;
            inputTokens += row.inputTokens ?? 0;
            outputTokens += row.outputTokens ?? 0;
            durations.push(row.durationMs);
            if (row.status !== "ok" && row.status !== "unset") errors += 1;
            inst.set(row.instance, (inst.get(row.instance) ?? 0) + 1);
        }
        durations.sort((a, b) => a - b);
        const tokens = inputTokens + outputTokens;
        out.push({
            model,
            provider: list[0]?.provider ?? null,
            n: list.length,
            cost,
            inputTokens,
            outputTokens,
            usdPerMtok: tokens > 0 ? (cost / tokens) * 1_000_000 : null,
            p50: percentile(durations, 0.5),
            p90: percentile(durations, 0.9),
            errors,
            instances: [...inst.entries()].sort((a, b) => b[1] - a[1]),
        });
    }
    return out.sort((a, b) => b.cost - a.cost || b.n - a.n);
}

export interface FlowLink {
    readonly provider: string;
    readonly model: string;
    readonly cost: number;
    readonly n: number;
}

/** 供给侧的「provider → model」花费带宽（归因流向） */
export function providerModelLinks(rows: readonly ActivityRow[]): FlowLink[] {
    const map = new Map<string, { cost: number; n: number }>();
    for (const row of rows) {
        if (row.kind !== "llm") continue;
        const provider = row.provider ?? "(未知)";
        const model = row.model ?? "(未知)";
        const key = `${provider}\u0000${model}`;
        const slot = map.get(key) ?? { cost: 0, n: 0 };
        slot.cost += row.cost ?? 0;
        slot.n += 1;
        map.set(key, slot);
    }
    return [...map.entries()]
        .map(([key, slot]) => {
            const [provider, model] = key.split("\u0000");
            return { provider: provider ?? "", model: model ?? "", ...slot };
        })
        .sort((a, b) => b.cost - a.cost);
}

// ── 通用小工具 ──────────────────────────────────────────────────────────────

function useWidth(ref: React.RefObject<HTMLDivElement | null>, fallback: number): number {
    const [width, setWidth] = useState(fallback);
    useEffect(() => {
        const el = ref.current;
        if (el === null) return;
        const apply = (): void => {
            const w = el.clientWidth;
            if (w > 0) setWidth(w);
        };
        apply();
        if (typeof ResizeObserver === "undefined") return;
        const ro = new ResizeObserver(apply);
        ro.observe(el);
        return () => ro.disconnect();
    }, [ref]);
    return width;
}

function findMainSvg(root: Element): PlotSvg | null {
    const svgs = [...root.querySelectorAll("svg")];
    if (svgs.length === 0) return root instanceof SVGSVGElement ? (root as PlotSvg) : null;
    const main = svgs.reduce((a, b) => (Number(b.getAttribute("width")) > Number(a.getAttribute("width")) ? b : a));
    return main as PlotSvg;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function shortText(value: string, max = 24): string {
    return value.length > max ? `${value.slice(0, max)}…` : value;
}

// ── ① 时序图（圈选时间窗）──────────────────────────────────────────────────

interface TimeGeom {
    readonly xs: PlotScale;
    readonly k: number;
}

function CostTimeChart(props: {
    points: readonly MinuteBucket[];
    range: readonly [number, number] | null;
    onRangeChange: (range: readonly [number, number] | null) => void;
    colorOf: (instance: string) => string;
}): React.ReactNode {
    const { points, range, onRangeChange, colorOf } = props;
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const boxRef = useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 900);
    const [geom, setGeom] = useState<TimeGeom | null>(null);
    const [ghost, setGhost] = useState<readonly [number, number] | null>(null);
    const [preview, setPreview] = useState<readonly [number, number] | null>(null);
    const dragRef = useRef<{
        mode: "create" | "left" | "right" | "move";
        startPx: number;
        startT: number;
        moved: boolean;
        base: readonly [number, number] | null;
    } | null>(null);

    const H = 220;
    const ML = 58;
    const MR = 12;
    const MT = 8;
    const MB = 24;
    const tMin = points.length > 0 ? (points[0]?.at ?? 0) : 0;
    const tMax = points.length > 0 ? (points[points.length - 1]?.at ?? 0) + 60_000 : 1;

    useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (points.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const instances = [...new Set(points.map((p) => p.instance))];
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: ML,
            marginRight: MR,
            marginTop: MT,
            marginBottom: MB,
            x: { label: null, ticks: 6, tickFormat: "%H:%M" },
            y: { label: "花费 USD", grid: true, tickFormat: (d: number) => `$${d.toFixed(3)}` },
            color: { domain: instances, range: instances.map(colorOf) },
            style: { fontFamily: "inherit", fontSize: "11px", background: "transparent", color: AXIS_TEXT },
            marks: [
                Plot.ruleY([0], { stroke: GRID_STROKE }),
                Plot.line(points, {
                    x: (d: MinuteBucket) => new Date(d.at),
                    y: "cost",
                    z: "instance",
                    stroke: "instance",
                    strokeWidth: 1.5,
                }),
                Plot.dot(points, {
                    x: (d: MinuteBucket) => new Date(d.at),
                    y: "cost",
                    fill: "instance",
                    r: 2.5,
                    title: (d: MinuteBucket) => `${d.instance} · ${clockText(d.at).slice(0, 5)} · ${money(d.cost)} · ${String(d.n)} 行`,
                }),
            ],
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        const mainSvg = findMainSvg(svg);
        if (mainSvg === null) return;
        const xs = mainSvg.scale?.("x");
        if (xs === undefined) return;
        const rect = mainSvg.getBoundingClientRect();
        const attrW = Number(mainSvg.getAttribute("width")) || rect.width || width;
        const k = attrW > 0 && rect.width > 0 ? rect.width / attrW : 1;
        setGeom({ xs, k });
    }, [points, width, colorOf, H, ML, MR, MT, MB]);

    const showRange = preview ?? range;
    const tOfPx = (px: number): number =>
        geom === null ? 0 : Number(geom.xs.invert(px / (geom.k || 1) + ML));
    const pxOfT = (t: number): number => (geom === null ? 0 : (geom.xs.apply(new Date(t)) - ML) * (geom.k || 1));
    const plotW = Math.max(10, width - ML - MR);
    const plotH = H - MT - MB;

    const clampRange = (a: number, b: number): readonly [number, number] => {
        const lo = Math.max(tMin, Math.min(a, b));
        const hi = Math.min(tMax, Math.max(a, b));
        return [lo, hi];
    };

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        let mode: "create" | "left" | "right" | "move" = "create";
        if (showRange !== null) {
            const l = pxOfT(showRange[0]);
            const r = pxOfT(showRange[1]);
            if (Math.abs(px - l) <= 8) mode = "left";
            else if (Math.abs(px - r) <= 8) mode = "right";
            else if (px > l && px < r) mode = "move";
        }
        dragRef.current = { mode, startPx: px, startT: tOfPx(px), moved: false, base: showRange };
        if (mode === "left" || mode === "right") setPreview(showRange);
        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
            // 测试环境 / 旧浏览器没有 pointer capture
        }
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const drag = dragRef.current;
        if (drag === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        if (Math.abs(px - drag.startPx) > 3) drag.moved = true;
        if (!drag.moved) return;
        if (drag.mode === "create") {
            setGhost([Math.min(drag.startPx, px), Math.max(drag.startPx, px)]);
            return;
        }
        const base = drag.base;
        if (base === null) return;
        const curT = tOfPx(px);
        if (drag.mode === "left") {
            setPreview(clampRange(curT, base[1]));
        } else if (drag.mode === "right") {
            setPreview(clampRange(base[0], curT));
        } else {
            const span = base[1] - base[0];
            const shift = curT - drag.startT;
            let a = base[0] + shift;
            let b = base[1] + shift;
            if (a < tMin) {
                a = tMin;
                b = tMin + span;
            }
            if (b > tMax) {
                b = tMax;
                a = tMax - span;
            }
            setPreview([a, b]);
        }
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        dragRef.current = null;
        setGhost(null);
        if (geom === null || drag === null) return;
        if (drag.mode === "create") {
            if (drag.moved) {
                const rect = e.currentTarget.getBoundingClientRect();
                const px = e.clientX - rect.left;
                const a = tOfPx(Math.min(drag.startPx, px));
                const b = tOfPx(Math.max(drag.startPx, px));
                if (b - a >= 60_000) {
                    onRangeChange(clampRange(a, b));
                    setPreview(null);
                    return;
                }
            }
            // 单击空白且有窗：清除圈选
            if (!drag.moved && range !== null) onRangeChange(null);
            setPreview(null);
            return;
        }
        if (preview !== null) onRangeChange(preview);
        setPreview(null);
    };

    return (
        <div ref={wrapRef} className="relative w-full" data-chart="analysis-time">
            <div ref={boxRef} />
            {geom !== null && (
                <div
                    className="absolute cursor-crosshair touch-none select-none"
                    style={{ left: ML, top: MT, width: plotW, height: plotH }}
                    data-testid="analysis-time-overlay"
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                >
                    {showRange !== null && (() => {
                        const l = Math.max(0, Math.min(plotW, pxOfT(showRange[0])));
                        const r = Math.max(0, Math.min(plotW, pxOfT(showRange[1])));
                        return (
                            <div
                                className="absolute inset-y-0 border-x-2 border-primary bg-primary/10"
                                style={{ left: l, width: Math.max(1, r - l) }}
                                data-range-band
                            >
                                <div
                                    className="absolute inset-y-0 -left-1 w-2 cursor-ew-resize bg-primary/40"
                                    data-handle="left"
                                    aria-label="拖动时间窗左边缘"
                                />
                                <div
                                    className="absolute inset-y-0 -right-1 w-2 cursor-ew-resize bg-primary/40"
                                    data-handle="right"
                                    aria-label="拖动时间窗右边缘"
                                />
                            </div>
                        );
                    })()}
                    {ghost !== null && (
                        <div
                            className="pointer-events-none absolute inset-y-0 border-x border-primary bg-primary/10"
                            style={{ left: ghost[0], width: Math.max(1, ghost[1] - ghost[0]) }}
                        />
                    )}
                </div>
            )}
        </div>
    );
}

// ── ②a 构成（按 model 的花费，可点柱过滤）──────────────────────────────────

function CostBars(props: {
    items: readonly CostSlice[];
    activeKey: string | null;
    onPick: (key: string | null) => void;
    colorOf: (key: string) => string;
}): React.ReactNode {
    const { items, activeKey, onPick, colorOf } = props;
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const boxRef = useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 320);
    const [geom, setGeom] = useState<{ xs: PlotScale; ys: PlotScale; k: number } | null>(null);
    const shown = useMemo(() => items.slice(0, 8), [items]);
    const H = Math.max(140, 24 + shown.length * 24);
    const ML = 96;
    const MR = 56;
    const MT = 6;
    const MB = 20;

    useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (shown.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const keys = shown.map((s) => s.key);
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: ML,
            marginRight: MR,
            marginTop: MT,
            marginBottom: MB,
            x: { label: null, grid: true, tickFormat: (d: number) => `$${d.toFixed(3)}` },
            y: { label: null, domain: keys, tickFormat: (d: string) => shortText(d, 12) },
            color: { domain: keys, range: keys.map(colorOf) },
            style: { fontFamily: "inherit", fontSize: "11px", background: "transparent", color: AXIS_TEXT },
            marks: [
                Plot.barX(shown, {
                    x: "cost",
                    y: "key",
                    fill: "key",
                    rx: 2,
                    opacity: (d: CostSlice) => (activeKey === null ? 0.85 : d.key === activeKey ? 1 : 0.25),
                    title: (d: CostSlice) => `${d.key} · ${money(d.cost)} · ${String(d.n)} 次`,
                }),
                Plot.text(shown, {
                    x: "cost",
                    y: "key",
                    text: (d: CostSlice) => money(d.cost),
                    dx: 4,
                    fontSize: 10,
                    fill: AXIS_TEXT,
                    textAnchor: "start",
                }),
            ],
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        const mainSvg = findMainSvg(svg);
        if (mainSvg === null) return;
        const xs = mainSvg.scale?.("x");
        const ys = mainSvg.scale?.("y");
        if (xs === undefined || ys === undefined) return;
        const rect = mainSvg.getBoundingClientRect();
        const attrW = Number(mainSvg.getAttribute("width")) || rect.width || width;
        const k = attrW > 0 && rect.width > 0 ? rect.width / attrW : 1;
        setGeom({ xs, ys, k });
    }, [shown, width, colorOf, activeKey, H, ML, MR, MT, MB]);

    const onClick = (e: React.MouseEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = boxRef.current?.getBoundingClientRect();
        const px = (e.clientX - (rect?.left ?? 0)) / (geom.k || 1);
        const py = (e.clientY - (rect?.top ?? 0)) / (geom.k || 1);
        const band = (H - MT - MB) / Math.max(1, shown.length);
        const zero = geom.xs.apply(0);
        for (const item of shown) {
            const top = geom.ys.apply(item.key);
            const end = geom.xs.apply(item.cost);
            if (py >= top - 2 && py <= top + band && px >= zero - 4 && px <= end + 4) {
                onPick(activeKey === item.key ? null : item.key);
                return;
            }
        }
    };

    if (shown.length === 0) {
        return <p className="py-6 text-center text-xs text-muted-foreground">窗口内没有花费行</p>;
    }
    return (
        <div ref={wrapRef} className="relative w-full">
            <div ref={boxRef} className="cursor-pointer" data-testid="analysis-bars" onClick={onClick} />
        </div>
    );
}

// ── ②b 散点（输入 tokens × 单次花费，点选到行）─────────────────────────────

function CostScatter(props: {
    rows: readonly ActivityRow[];
    selected: ActivityRow | null;
    onSelect: (row: ActivityRow | null) => void;
    colorOf: (model: string) => string;
}): React.ReactNode {
    const { rows, selected, onSelect, colorOf } = props;
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const boxRef = useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 340);
    const [geom, setGeom] = useState<{ xs: PlotScale; ys: PlotScale; k: number } | null>(null);

    const points = useMemo(
        () => rows.filter((r) => r.kind === "llm" && r.inputTokens !== null && r.cost !== null && r.cost > 0),
        [rows],
    );

    const H = 240;
    const ML = 54;
    const MR = 10;
    const MT = 8;
    const MB = 30;

    useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (points.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const models = [...new Set(points.map((p) => p.model ?? "(未知)"))];
        const marks: Plot.Markish[] = [
            Plot.dot(points, {
                x: "inputTokens",
                y: "cost",
                fill: (d: ActivityRow) => d.model ?? "(未知)",
                r: 2.5,
                opacity: 0.7,
                title: (d: ActivityRow) =>
                    `${d.instance} · ${d.model ?? "?"} · 输入 ${num(d.inputTokens ?? 0)} · ${money(d.cost ?? 0)} · ${String(Math.round(d.durationMs))}ms`,
            }),
        ];
        if (selected !== null) {
            marks.push(
                Plot.dot([selected], {
                    x: "inputTokens",
                    y: "cost",
                    fill: "none",
                    stroke: "#ffffff",
                    strokeWidth: 2,
                    r: 6,
                }),
            );
        }
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: ML,
            marginRight: MR,
            marginTop: MT,
            marginBottom: MB,
            x: { label: "输入 tokens", ticks: 4, tickFormat: (d: number) => num(d) },
            y: { type: "log", label: "单次花费 USD", grid: true, tickFormat: (d: number) => `$${d.toFixed(3)}` },
            color: { domain: models, range: models.map(colorOf) },
            style: { fontFamily: "inherit", fontSize: "11px", background: "transparent", color: AXIS_TEXT },
            marks,
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        const mainSvg = findMainSvg(svg);
        if (mainSvg === null) return;
        const xs = mainSvg.scale?.("x");
        const ys = mainSvg.scale?.("y");
        if (xs === undefined || ys === undefined) return;
        const rect = mainSvg.getBoundingClientRect();
        const attrW = Number(mainSvg.getAttribute("width")) || rect.width || width;
        const k = attrW > 0 && rect.width > 0 ? rect.width / attrW : 1;
        setGeom({ xs, ys, k });
    }, [points, width, colorOf, selected, H, ML, MR, MT, MB]);

    const nearest = (px: number, py: number): ActivityRow | null => {
        if (geom === null) return null;
        let best: ActivityRow | null = null;
        let bestDist = 18;
        for (const row of points) {
            const x = geom.xs.apply(row.inputTokens);
            const y = geom.ys.apply(row.cost);
            const d = Math.hypot(x - px, y - py);
            if (d < bestDist) {
                bestDist = d;
                best = row;
            }
        }
        return best;
    };

    const onClick = (e: React.MouseEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = boxRef.current?.getBoundingClientRect();
        const px = (e.clientX - (rect?.left ?? 0)) / (geom.k || 1);
        const py = (e.clientY - (rect?.top ?? 0)) / (geom.k || 1);
        const hit = nearest(px, py);
        if (hit !== null) onSelect(selected === hit ? null : hit);
    };

    if (points.length === 0) {
        return <p className="py-6 text-center text-xs text-muted-foreground">窗口内没有带 token / 花费的 llm 行</p>;
    }
    return (
        <div ref={wrapRef} className="relative w-full">
            <div ref={boxRef} className="cursor-pointer" data-testid="analysis-scatter" onClick={onClick} />
        </div>
    );
}

// ── ②c 归因流向（provider → model 带状流向，手写 SVG）──────────────────────

function ProviderModelFlow(props: {
    links: readonly FlowLink[];
    activeModel: string | null;
    onPickModel: (model: string | null) => void;
    colorOf: (model: string) => string;
}): React.ReactNode {
    const { links, activeModel, onPickModel, colorOf } = props;
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 360);
    const H = 230;
    const LEFT = 96;
    const RIGHT = 150;
    const TOP = 10;
    const BOTTOM = 10;
    const NODE_W = 10;

    if (links.length === 0) {
        return <p className="py-10 text-center text-xs text-muted-foreground">窗口内没有 llm 请求</p>;
    }

    const aggregate = (key: "provider" | "model"): Array<{ name: string; cost: number; n: number }> => {
        const m = new Map<string, { cost: number; n: number }>();
        for (const l of links) {
            const cur = m.get(l[key]) ?? { cost: 0, n: 0 };
            cur.cost += l.cost;
            cur.n += l.n;
            m.set(l[key], cur);
        }
        return [...m.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.cost - a.cost);
    };

    const layout = <T extends { cost: number }>(items: readonly T[], gap: number): Array<T & { y0: number; y1: number }> => {
        const avail = H - TOP - BOTTOM - gap * Math.max(0, items.length - 1);
        const sum = items.reduce((a, i) => a + i.cost, 0) || 1;
        let y = TOP;
        return items.map((item) => {
            const h = Math.max(1, (item.cost / sum) * avail);
            const out = { ...item, y0: y, y1: y + h };
            y += h + gap;
            return out;
        });
    };

    const providers = aggregate("provider");
    const models = aggregate("model");
    const provNodes = layout(providers, 8);
    const modelNodes = layout(models, 8);
    const orderedLinks = [...links].sort(
        (a, b) =>
            provNodes.findIndex((n) => n.name === a.provider) - provNodes.findIndex((n) => n.name === b.provider) ||
            modelNodes.findIndex((n) => n.name === a.model) - modelNodes.findIndex((n) => n.name === b.model),
    );
    const provIndex = new Map(provNodes.map((n) => [n.name, n]));
    const modelIndex = new Map(modelNodes.map((n) => [n.name, n]));
    const provCursor = new Map<string, number>();
    const modelCursor = new Map<string, number>();
    const x1 = LEFT;
    const x2 = Math.max(x1 + 20, width - RIGHT);
    const total = links.reduce((a, l) => a + l.cost, 0);

    const ribbons = orderedLinks.flatMap((l) => {
        const pn = provIndex.get(l.provider);
        const mn = modelIndex.get(l.model);
        if (pn === undefined || mn === undefined) return [];
        const pScale = (pn.y1 - pn.y0) / (pn.cost || 1);
        const mScale = (mn.y1 - mn.y0) / (mn.cost || 1);
        const pStart = provCursor.get(l.provider) ?? pn.y0;
        const mStart = modelCursor.get(l.model) ?? mn.y0;
        const ph = Math.max(0.5, l.cost * pScale);
        const mh = Math.max(0.5, l.cost * mScale);
        provCursor.set(l.provider, pStart + ph);
        modelCursor.set(l.model, mStart + mh);
        const py0 = pStart;
        const py1 = pStart + ph;
        const my0 = mStart;
        const my1 = mStart + mh;
        const xm = (x1 + x2) / 2;
        const d =
            `M ${x1} ${py0} C ${xm} ${py0}, ${xm} ${my0}, ${x2} ${my0} ` +
            `L ${x2} ${my1} C ${xm} ${my1}, ${xm} ${py1}, ${x1} ${py1} Z`;
        const active = activeModel !== null && activeModel === l.model;
        return [
            {
                link: l,
                d,
                active,
                onClick: () => onPickModel(active ? null : l.model),
            },
        ];
    });

    return (
        <div ref={wrapRef} className="relative w-full">
            <svg width={width} height={H} role="img" aria-label="provider → model 的花费流向" data-testid="analysis-flow">
                {ribbons.map((r, i) => (
                    <path
                        key={`${r.link.provider}-${r.link.model}-${String(i)}`}
                        data-flow-link={r.link.model}
                        d={r.d}
                        style={{ fill: colorOf(r.link.model) }}
                        fillOpacity={
                            activeModel === null ? (r.active ? 0.75 : 0.45) : r.active ? 0.8 : 0.12
                        }
                        stroke="none"
                        className="cursor-pointer"
                        onClick={r.onClick}
                    >
                        <title>
                            {r.link.provider} → {r.link.model}：{money(r.link.cost)} · {String(r.link.n)} 次
                        </title>
                    </path>
                ))}
                {provNodes.map((p) => (
                    <g key={p.name}>
                        <rect
                            x={LEFT - NODE_W}
                            y={p.y0}
                            width={NODE_W}
                            height={Math.max(1, p.y1 - p.y0)}
                            fill="#94a3b8"
                            opacity={0.6}
                        />
                        <text x={LEFT - NODE_W - 6} y={p.y0 + Math.max(8, Math.min(12, (p.y1 - p.y0) / 2 + 3))} textAnchor="end" fontSize={10} fill={AXIS_TEXT}>
                            {shortText(p.name, 14)}
                        </text>
                    </g>
                ))}
                {modelNodes.map((m) => {
                    const active = activeModel !== null && activeModel === m.name;
                    return (
                        <g key={m.name}>
                            <rect
                                x={x2}
                                y={m.y0}
                                width={NODE_W}
                                height={Math.max(1, m.y1 - m.y0)}
                                style={{ fill: colorOf(m.name) }}
                                opacity={active ? 1 : activeModel === null ? 0.85 : 0.25}
                                className="cursor-pointer"
                                onClick={() => onPickModel(active ? null : m.name)}
                            />
                            <text x={x2 + NODE_W + 4} y={m.y0 + Math.max(8, Math.min(12, (m.y1 - m.y0) / 2 + 3))} fontSize={10} fill={AXIS_TEXT}>
                                {shortText(m.name, 18)} · {total > 0 ? `${Math.round((m.cost / total) * 100)}%` : "—"}
                            </text>
                        </g>
                    );
                })}
            </svg>
        </div>
    );
}

// ── ③ 行详情 / 模型特点表 ───────────────────────────────────────────────────

function RowDetail(props: { row: ActivityRow | null }): React.ReactNode {
    const { row } = props;
    if (row === null) {
        return <p className="py-6 text-center text-xs text-muted-foreground">点散点或下面一条，看这一行的明细</p>;
    }
    const fields: Array<[string, string]> = [
        ["时间", `${row.time}（${row.minute}）`],
        ["实例", row.instance],
        ["app / launch", `${row.app ?? "—"} / ${row.launch ?? "—"}`],
        ["类型", `${row.kind} · ${row.span}`],
        ["状态", row.status],
        ["model", row.model ?? "—"],
        ["provider", row.provider ?? "—"],
        ["花费", row.cost === null ? "—" : money(row.cost)],
        ["输入 / 输出 tokens", `${row.inputTokens === null ? "—" : num(row.inputTokens)} / ${row.outputTokens === null ? "—" : num(row.outputTokens)}`],
        ["耗时", `${String(Math.round(row.durationMs))} ms`],
        ["ttfb", row.ttfbMs === null ? "—" : `${String(Math.round(row.ttfbMs))} ms`],
        ["finish", row.finishReason ?? "—"],
        ["工具", row.tool ?? "—"],
        ["brief", row.brief ?? "—"],
        ["traceId", row.traceId === "" ? "—" : row.traceId],
    ];
    return (
        <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]">
            {fields.map(([label, value]) => (
                <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="truncate tabular-nums" title={value}>
                        {value}
                    </dd>
                </div>
            ))}
        </dl>
    );
}

function ModelProfileTable(props: {
    stats: readonly ModelStat[];
    activeModel: string | null;
    onPickModel: (model: string | null) => void;
}): React.ReactNode {
    const { stats, activeModel, onPickModel } = props;
    if (stats.length === 0) {
        return <p className="py-6 text-center text-xs text-muted-foreground">窗口内没有 llm 行</p>;
    }
    return (
        <table className="w-full text-[11px] tabular-nums">
            <thead className="text-muted-foreground">
                <tr className="text-left">
                    <th className="py-0.5">model</th>
                    <th className="py-0.5">次数</th>
                    <th className="py-0.5">花费</th>
                    <th className="py-0.5">$/Mtok</th>
                    <th className="py-0.5">输入 tok</th>
                    <th className="py-0.5">输出 tok</th>
                    <th className="py-0.5">P50</th>
                    <th className="py-0.5">P90</th>
                    <th className="py-0.5">错误</th>
                    <th className="py-0.5">实例分布</th>
                </tr>
            </thead>
            <tbody>
                {stats.map((s) => {
                    const active = activeModel === s.model;
                    return (
                        <tr
                            key={s.model}
                            className={`cursor-pointer ${active ? "bg-primary/10" : "hover:bg-surface-high"}`}
                            onClick={() => onPickModel(active ? null : s.model)}
                        >
                            <td className="max-w-[220px] truncate py-0.5" title={`${s.model}（${s.provider ?? "—"}）`}>
                                {s.model}
                            </td>
                            <td className="py-0.5">{String(s.n)}</td>
                            <td className="py-0.5">{money(s.cost)}</td>
                            <td className="py-0.5">{s.usdPerMtok === null ? "—" : `$${s.usdPerMtok.toFixed(2)}`}</td>
                            <td className="py-0.5">{num(s.inputTokens)}</td>
                            <td className="py-0.5">{num(s.outputTokens)}</td>
                            <td className="py-0.5">{String(Math.round(s.p50))}ms</td>
                            <td className="py-0.5">{String(Math.round(s.p90))}ms</td>
                            <td className={`py-0.5 ${s.errors > 0 ? "text-error" : ""}`}>{String(s.errors)}</td>
                            <td className="max-w-[200px] truncate py-0.5" title={s.instances.map(([i, n]) => `${i}×${String(n)}`).join(" · ")}>
                                {s.instances.map(([i, n]) => `${shortText(i, 14)}×${String(n)}`).join(" ")}
                            </td>
                        </tr>
                    );
                })}
            </tbody>
        </table>
    );
}

// ── 页面 ───────────────────────────────────────────────────────────────────

export function AnalysisPage(props: { ctx: UiContext }): React.JSX.Element {
    const [windowMin, setWindowMin] = useState<number>(30);
    const [auto, setAuto] = useState<boolean>(true);
    const [snap, setSnap] = useState<EventsSnapshot | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [view, setView] = useState<"cost" | "model">("cost");
    const [range, setRange] = useState<readonly [number, number] | null>(null);
    const [focusInstance, setFocusInstance] = useState<string | null>(null);
    const [focusModel, setFocusModel] = useState<string | null>(null);
    const [selected, setSelected] = useState<ActivityRow | null>(null);

    useEffect(() => {
        let cancelled = false;
        const fetchOnce = async (): Promise<void> => {
            try {
                const next = await props.ctx.client.events.rows({ windowMin });
                if (cancelled) return;
                setSnap(next);
                setError(null);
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
    }, [props.ctx.client, windowMin, auto]);

    const rows = snap?.rows ?? EMPTY_ROWS;

    const buckets = useMemo(() => minuteBuckets(rows), [rows]);
    const instances = useMemo(() => [...new Set(rows.map((r) => r.instance))], [rows]);
    const models = useMemo(() => {
        const set = new Set<string>();
        for (const r of rows) {
            if (r.kind === "llm" && r.model !== null) set.add(r.model);
        }
        return [...set];
    }, [rows]);

    const instanceColors = useMemo(() => {
        const map = new Map<string, string>();
        instances.forEach((name, i) => map.set(name, colorAt(i)));
        return map;
    }, [instances]);
    const instanceColor = useCallback((name: string) => instanceColors.get(name) ?? "#5f6368", [instanceColors]);

    const modelColors = useMemo(() => {
        const map = new Map<string, string>();
        models.forEach((name, i) => map.set(name, colorAt(i)));
        return map;
    }, [models]);
    const modelColor = useCallback((name: string) => modelColors.get(name) ?? "#5f6368", [modelColors]);

    const ranged = useMemo(
        () => (range === null ? rows : rows.filter((r) => r.ts >= range[0] && r.ts <= range[1])),
        [rows, range],
    );
    const instScoped = useMemo(
        () => (focusInstance === null ? ranged : ranged.filter((r) => r.instance === focusInstance)),
        [ranged, focusInstance],
    );
    const scoped = useMemo(
        () => (focusModel === null ? instScoped : instScoped.filter((r) => r.model === focusModel)),
        [instScoped, focusModel],
    );

    const llmScoped = useMemo(() => instScoped.filter((r) => r.kind === "llm"), [instScoped]);
    const costSlices = useMemo(() => costBy(llmScoped, "model"), [llmScoped]);
    const flowLinks = useMemo(() => providerModelLinks(llmScoped), [llmScoped]);
    const stats = useMemo(() => modelStats(llmScoped), [llmScoped]);
    const topRows = useMemo(
        () =>
            [...llmScoped]
                .filter((r) => r.cost !== null)
                .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0))
                .slice(0, 6),
        [llmScoped],
    );
    const totalCost = useMemo(() => scoped.reduce((sum, r) => sum + (r.cost ?? 0), 0), [scoped]);

    const toggleInstance = (name: string): void => {
        setFocusInstance((cur) => (cur === name ? null : name));
    };

    return (
        <div className="flex h-full min-h-0 flex-col gap-1 p-1 text-xs">
            <div className="flex flex-wrap items-center gap-2 px-1">
                <span className="font-medium">分析 · 跨实例花费与模型视角</span>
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
                <button
                    type="button"
                    onClick={() => setView("cost")}
                    className={`rounded border px-1.5 py-0.5 text-[11px] ${
                        view === "cost"
                            ? "border-primary bg-primary/10 text-on-surface"
                            : "border-outline text-muted-foreground hover:text-on-surface"
                    }`}
                >
                    花费
                </button>
                <button
                    type="button"
                    onClick={() => setView("model")}
                    className={`rounded border px-1.5 py-0.5 text-[11px] ${
                        view === "model"
                            ? "border-primary bg-primary/10 text-on-surface"
                            : "border-outline text-muted-foreground hover:text-on-surface"
                    }`}
                >
                    模型特点
                </button>
                {snap === null ? null : (
                    <span className="text-muted-foreground">
                        {String(snap.rows.length)} 行 · {String(instances.length)} 个实例 ·{" "}
                        {clockText(snap.at)}
                        {snap.truncated ? " · 已截断（看最近的行）" : ""}
                    </span>
                )}
                {error === null ? null : <span className="text-destructive">{error}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-1 px-1">
                <span className="text-muted-foreground">时间窗</span>
                {range === null ? (
                    <span className="text-muted-foreground">全部（在时序图上拖选）</span>
                ) : (
                    <span className="tabular-nums">
                        {clockText(range[0])} – {clockText(range[1])} · {String(scoped.length)} 行 · {money(totalCost)}
                        <button
                            type="button"
                            className="ml-1 rounded border border-outline px-1 text-[10px]"
                            onClick={() => setRange(null)}
                        >
                            清除
                        </button>
                    </span>
                )}
                <span className="ml-2 text-muted-foreground">实例</span>
                <button
                    type="button"
                    onClick={() => setFocusInstance(null)}
                    className={`rounded border px-1.5 py-0.5 text-[11px] ${
                        focusInstance === null
                            ? "border-primary bg-primary/10 text-on-surface"
                            : "border-outline text-muted-foreground hover:text-on-surface"
                    }`}
                >
                    全部
                </button>
                {instances.map((name) => (
                    <button
                        key={name}
                        type="button"
                        onClick={() => toggleInstance(name)}
                        className={`rounded border px-1.5 py-0.5 text-[11px] ${
                            focusInstance === name
                                ? "border-primary bg-primary/10 text-on-surface"
                                : "border-outline text-muted-foreground hover:text-on-surface"
                        }`}
                    >
                        {name}
                    </button>
                ))}
                {focusModel === null ? null : (
                    <button
                        type="button"
                        onClick={() => setFocusModel(null)}
                        className="rounded border border-primary bg-primary/10 px-1.5 py-0.5 text-[11px] text-on-surface"
                    >
                        模型：{shortText(focusModel, 20)} ×
                    </button>
                )}
                <span className="ml-auto text-muted-foreground">
                    花费 {money(totalCost)} · {String(scoped.filter((r) => r.kind === "llm").length)} 次 llm
                </span>
            </div>

            <CostTimeChart points={buckets} range={range} onRangeChange={setRange} colorOf={instanceColor} />

            {view === "cost" ? (
                <div className="grid min-h-0 flex-1 grid-cols-2 gap-1 overflow-auto">
                    <section className="rounded border border-outline/60 p-1">
                        <div className="mb-1 font-medium text-muted-foreground">花费构成 · 按 model（点柱过滤）</div>
                        <CostBars items={costSlices} activeKey={focusModel} onPick={setFocusModel} colorOf={modelColor} />
                    </section>
                    <section className="rounded border border-outline/60 p-1">
                        <div className="mb-1 font-medium text-muted-foreground">散点 · 输入 tokens × 单次花费（点选行）</div>
                        <CostScatter rows={llmScoped} selected={selected} onSelect={setSelected} colorOf={modelColor} />
                    </section>
                    <section className="rounded border border-outline/60 p-1">
                        <div className="mb-1 font-medium text-muted-foreground">归因流向 · provider → model（点带过滤）</div>
                        <ProviderModelFlow links={flowLinks} activeModel={focusModel} onPickModel={setFocusModel} colorOf={modelColor} />
                    </section>
                    <section className="rounded border border-outline/60 p-1">
                        <div className="mb-1 font-medium text-muted-foreground">行详情</div>
                        <RowDetail row={selected} />
                        {selected === null ? (
                            <div className="mt-1">
                                <div className="text-muted-foreground">最贵 6 条</div>
                                {topRows.map((row) => (
                                    <button
                                        key={`${row.traceId}:${row.spanId}`}
                                        type="button"
                                        className="block w-full truncate text-left tabular-nums hover:bg-surface-high"
                                        onClick={() => setSelected(row)}
                                    >
                                        {row.instance} · {row.model ?? row.kind} · {money(row.cost ?? 0)} ·{" "}
                                        {num(row.inputTokens ?? 0)} tok
                                    </button>
                                ))}
                            </div>
                        ) : null}
                    </section>
                </div>
            ) : (
                <div className="min-h-0 flex-1 overflow-auto rounded border border-outline/60 p-1">
                    <ModelProfileTable stats={stats} activeModel={focusModel} onPickModel={setFocusModel} />
                    {focusModel === null ? null : (
                        <div className="mt-1">
                            <div className="text-muted-foreground">
                                {focusModel} 的实例分布 / 最贵行
                            </div>
                            {topRows
                                .filter((row) => row.model === focusModel)
                                .map((row) => (
                                    <div key={`${row.traceId}:${row.spanId}`} className="truncate tabular-nums">
                                        {row.instance} · {clockText(row.ts)} · {money(row.cost ?? 0)} · {num(row.inputTokens ?? 0)} tok
                                    </div>
                                ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
