/**
 * local-traces.tsx —— 「观测 → 调用链」的本机 trace 查看器（**不依赖 OTEL 外送**）。
 *
 * 用户 2026-12-18：「逻辑是不是错了，应该是 diy2 暴露监控指标为 prometheus、写 trace 为文件，
 * dev 应该不需要配置到 OTEL_EXPORTER_OTLP_ENDPOINT 吧？」—— 对：trace 的**自包含主账**是
 * 各实例 `<home>/log/trace/<日期>.jsonl`（本地文件），dev 直接读文件即可看 trace/瀑布；
 * Jaeger 只是**可选外送**（OTLP push）。
 *
 * 数据来源：`eventsRows`（dev-core 的 EventsManager —— 与「运转」页同一份 span 行），客户端按
 * `traceId` 分组：左侧列最近 trace（时间 / 实例 / 根 span / 时长 / span 数 / 花费），点开右侧看
 * span 瀑布（按 parentSpanId 缩进 + 时长条 + token / cost / brief）。
 */

import { useEffect, useMemo, useState } from "react";

import type { ActivityRow } from "@diy-agent/dev-core/shared";
import { Card, type UiContext } from "./app.js";

interface TraceSummary {
    readonly traceId: string;
    readonly instance: string;
    readonly start: number;
    readonly durationMs: number;
    readonly spans: number;
    readonly cost: number;
    readonly root: string;
    readonly chatId: string | null;
}

function timeText(ts: number): string {
    return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
}

function msText(ms: number): string {
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function summaryOf(traceId: string, spans: readonly ActivityRow[]): TraceSummary {
    let start = Number.POSITIVE_INFINITY;
    let end = 0;
    let cost = 0;
    let root: ActivityRow | undefined;
    for (const row of spans) {
        start = Math.min(start, row.ts);
        end = Math.max(end, row.ts + row.durationMs);
        cost += row.cost ?? 0;
        if (root === undefined || (row.parentSpanId === null && root.parentSpanId !== null)) root = row;
        else if (row.parentSpanId === null && root.parentSpanId === null && row.ts < root.ts) root = row;
    }
    return {
        traceId,
        instance: root?.instance ?? spans[0]?.instance ?? "?",
        start,
        durationMs: Math.max(0, end - start),
        spans: spans.length,
        cost,
        root: root?.span ?? "?",
        chatId: root?.chatId ?? null,
    };
}

export function LocalTraces(props: { ctx: UiContext }): React.JSX.Element {
    const { ctx } = props;
    const [rows, setRows] = useState<readonly ActivityRow[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [selected, setSelected] = useState<string | null>(null);

    useEffect(() => {
        let alive = true;
        const tick = async (): Promise<void> => {
            try {
                const snap = await ctx.client.events.rows({ windowMin: 60, limit: 20000 });
                if (!alive) return;
                setRows(snap.rows);
                setError(null);
            } catch (e: unknown) {
                if (alive) setError(e instanceof Error ? e.message : String(e));
            }
        };
        void tick();
        const timer = setInterval(() => void tick(), 5000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [ctx.client]);

    const { byTrace, summaries } = useMemo(() => {
        const map = new Map<string, ActivityRow[]>();
        for (const row of rows) {
            if (row.kind === "rpc") continue; // rpc 大量且不在 turn 的 trace 树里
            const list = map.get(row.traceId);
            if (list === undefined) map.set(row.traceId, [row]);
            else list.push(row);
        }
        const list = [...map.entries()]
            .map(([traceId, spans]) => summaryOf(traceId, spans))
            .sort((a, b) => b.start - a.start)
            .slice(0, 40);
        return { byTrace: map, summaries: list };
    }, [rows]);

    const spans = selected === null ? [] : [...(byTrace.get(selected) ?? [])].sort((a, b) => a.ts - b.ts);

    /** 以 parentSpanId 算缩进深度（父不在窗口里就按 0） */
    const depths = useMemo(() => {
        const map = new Map<string, number>();
        const byId = new Map(spans.map((span) => [span.spanId, span]));
        const depthOf = (row: ActivityRow, guard: number): number => {
            if (row.parentSpanId === null || guard <= 0) return 0;
            const parent = byId.get(row.parentSpanId);
            if (parent === undefined) return 0;
            return Math.min(10, depthOf(parent, guard - 1) + 1);
        };
        for (const span of spans) map.set(span.spanId, depthOf(span, 12));
        return map;
    }, [spans]);

    const maxMs = spans.reduce((max, row) => Math.max(max, row.durationMs), 1);
    const selectedSummary = summaries.find((item) => item.traceId === selected) ?? null;

    return (
        <Card title="本机 trace（直接读各实例 log/trace/*.jsonl · 不依赖 OTEL 外送）">
            {error !== null ? <div className="text-[11px] text-error">读取失败：{error}</div> : null}
            {summaries.length === 0 ? (
                <div className="text-[11px] text-on-surface-variant">
                    {error === null ? "最近 60 分钟没有 trace（文件里没有 span）" : ""}
                </div>
            ) : (
                <div className="flex min-h-0 gap-2 text-[11px]">
                    <div className="flex max-h-72 w-[320px] flex-col overflow-auto rounded border border-outline/60">
                        {summaries.map((item) => (
                            <button
                                key={item.traceId}
                                type="button"
                                onClick={() => setSelected(item.traceId)}
                                className={`flex flex-col items-start border-b border-outline/30 px-1 py-0.5 text-left last:border-b-0 hover:bg-surface-high ${
                                    selected === item.traceId ? "bg-primary/10" : ""
                                }`}
                            >
                                <span className="w-full truncate font-mono text-[10px]">
                                    {timeText(item.start)} · {msText(item.durationMs)} · {item.root}
                                </span>
                                <span className="w-full truncate text-[10px] text-on-surface-variant">
                                    {item.instance} · {String(item.spans)} spans
                                    {item.cost > 0 ? ` · $${item.cost.toFixed(4)}` : ""}
                                </span>
                            </button>
                        ))}
                    </div>
                    <div className="min-w-0 max-h-72 flex-1 overflow-auto rounded border border-outline/60 p-1">
                        {selected === null || selectedSummary === null ? (
                            <div className="text-on-surface-variant">左边点一条 trace 看 span 瀑布</div>
                        ) : (
                            <div className="flex flex-col gap-0.5 font-mono text-[10px]">
                                <div className="mb-0.5 text-on-surface-variant">
                                    {selectedSummary.root} · {selectedSummary.instance} ·{" "}
                                    {msText(selectedSummary.durationMs)} · {String(selectedSummary.spans)} spans
                                    {selectedSummary.chatId === null ? "" : ` · chat ${selectedSummary.chatId.slice(0, 8)}`}
                                </div>
                                {spans.map((row) => {
                                    const depth = depths.get(row.spanId) ?? 0;
                                    const width = Math.max(1, Math.round((row.durationMs / maxMs) * 100));
                                    return (
                                        <div key={`${row.traceId}:${row.spanId}`} className="flex items-center gap-1">
                                            <span className="w-12 shrink-0 tabular-nums text-on-surface-variant">
                                                {timeText(row.ts)}
                                            </span>
                                            <span
                                                className="w-[210px] shrink-0 truncate"
                                                style={{ paddingLeft: `${String(depth * 10)}px` }}
                                                title={`${row.span} ${row.kind}`}
                                            >
                                                {depth > 0 ? "└ " : ""}
                                                {row.span}
                                            </span>
                                            <span className="w-12 shrink-0 text-right tabular-nums">
                                                {msText(row.durationMs)}
                                            </span>
                                            <span className="h-1.5 w-24 shrink-0 rounded bg-surface-high">
                                                <span
                                                    className={`block h-1.5 rounded ${
                                                        row.status === "error" ? "bg-error" : "bg-primary"
                                                    }`}
                                                    style={{ width: `${String(width)}%` }}
                                                />
                                            </span>
                                            <span className="min-w-0 flex-1 truncate text-on-surface-variant">
                                                {row.inputTokens !== null ? `in ${String(row.inputTokens)} ` : ""}
                                                {row.outputTokens !== null ? `out ${String(row.outputTokens)} ` : ""}
                                                {row.cost !== null ? `$${row.cost.toFixed(4)} ` : ""}
                                                {row.brief !== null ? row.brief : ""}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </div>
            )}
        </Card>
    );
}
