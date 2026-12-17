/**
 * metrics.tsx —— dev 的「监控」页：本机指标库（VictoriaMetrics）的开关 / 链接 / 抓取目标。
 *
 * 只做投影：状态与动作全在主进程（dev-page 的 MetricsManager），这里不 spawn、不读盘。
 * UI 目标：
 *   · 一眼看到 VM 是否在跑、vmui / API / 日志 / 数据目录在哪
 *   · 看到每个实例有没有被真正抓取（没有 `/metrics` 的实例明确标出来）
 *   · 给 agent 的入口（API URL + MCP 环境变量 + 可直接粘的 curl）
 */
import { useCallback, useEffect, useState } from "react";
import type { MetricsStatus } from "@diy-agent/dev-core/shared";
import { BTN, Card, KV, type UiContext } from "./app.js";
import { MetricsCharts } from "./metrics-charts.js";

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function vmuiQueryUrl(status: MetricsStatus, expr: string): string {
    const params = new URLSearchParams({ "g0.expr": expr, "g0.tab": "0", "g0.range_input": "30m" });
    return `${status.vmuiUrl}#/?${params.toString()}`;
}

/**
 * vmui 的预定义 dashboard 页（`#/dashboards`）：dashboards 页缺省选中第 0 份，
 * 而现在只有一份 `diy2-overview.json`（dev-core/dashboards）——不用再让人在 vmui 里找。
 */
function vmuiDashboardUrl(status: MetricsStatus, range = "30m"): string {
    const params = new URLSearchParams({ "g0.range_input": range });
    return `${status.vmuiUrl}#/dashboards?${params.toString()}`;
}

export function MetricsPage(props: { ctx: UiContext; notify: (text: string) => void }) {
    const { ctx } = props;
    const [status, setStatus] = useState<MetricsStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);

    const load = useCallback(async (): Promise<void> => {
        try {
            setStatus(await ctx.client.metrics.status());
            setError(null);
        } catch (e: unknown) {
            setError(errorText(e));
        }
    }, [ctx.client]);

    useEffect(() => {
        let alive = true;
        const tick = async (): Promise<void> => {
            try {
                const next = await ctx.client.metrics.status();
                if (alive) {
                    setStatus(next);
                    setError(null);
                }
            } catch (e: unknown) {
                if (alive) setError(errorText(e));
            }
        };
        void tick();
        const timer = setInterval(() => void tick(), 2000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [ctx.client]);

    const act = async (label: string, fn: () => Promise<MetricsStatus | void>): Promise<void> => {
        setBusy(label);
        try {
            const next = await fn();
            if (next !== undefined) setStatus(next);
            else await load();
            props.notify(`${label}：完成`);
        } catch (e: unknown) {
            const text = errorText(e);
            setError(text);
            props.notify(`${label}失败：${text}`);
        } finally {
            setBusy(null);
        }
    };

    const open = async (which: "vmui" | "api" | "metrics" | "log" | "data"): Promise<void> => {
        const result = await ctx.client.metrics.open(which);
        props.notify(result.ok ? `已打开：${result.reason}` : `打开失败：${result.reason}`);
    };

    const copy = async (text: string): Promise<void> => {
        try {
            await navigator.clipboard.writeText(text);
            props.notify("已复制");
        } catch {
            props.notify("复制失败（浏览器权限）");
        }
    };

    if (status === null) {
        return (
            <div className="flex h-full items-center justify-center text-[12px] text-on-surface-variant">
                {error === null ? "读取指标库状态…" : `读取失败：${error}`}
            </div>
        );
    }

    const targets = status.targets;
    return (
        <div className="flex h-full flex-col gap-2 overflow-auto p-2">
            <div className="flex items-baseline gap-2">
                <h1 className="text-[14px] font-medium">本机指标库</h1>
                <span className="text-[11px] text-on-surface-variant">
                    VictoriaMetrics · 自动抓取本机实例的 /metrics
                </span>
                <span className={`ml-auto text-[11px] ${status.running ? "text-success" : "text-on-surface-variant"}`}>
                    {status.running ? `运行中（pid ${String(status.pid)}）` : "未运行"}
                </span>
            </div>

            {error !== null ? (
                <div className="rounded-md border border-error p-2 text-[11px] text-error">{error}</div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1">
                <button
                    type="button"
                    className={BTN}
                    disabled={busy !== null || status.running}
                    onClick={() => void act("启动指标库", () => ctx.client.metrics.start())}
                >
                    {busy === "启动指标库" ? "启动中…" : "启动"}
                </button>
                <button
                    type="button"
                    className={BTN}
                    disabled={busy !== null || !status.running}
                    onClick={() => void act("停止指标库", () => ctx.client.metrics.stop())}
                >
                    {busy === "停止指标库" ? "停止中…" : "停止"}
                </button>
                <button type="button" className={BTN} onClick={() => void open("vmui")}>
                    打开 vmui
                </button>
                <button
                    type="button"
                    className={BTN}
                    onClick={() =>
                        void ctx.client
                            .openUrl(vmuiDashboardUrl(status))
                            .then((res) =>
                                props.notify(res.ok ? "已打开 vmui（diy2 性能总览）" : `打开失败：${res.reason}`),
                            )
                    }
                >
                    diy2 性能总览
                </button>
                <button type="button" className={BTN} onClick={() => void open("metrics")}>
                    VM /metrics
                </button>
                <button type="button" className={BTN} onClick={() => void open("log")}>
                    日志
                </button>
                <button type="button" className={BTN} onClick={() => void open("data")}>
                    数据目录
                </button>
                <button type="button" className={BTN} onClick={() => void load()}>
                    刷新
                </button>
            </div>

            {/* 自绘图表面板（Recharts）：vmui 的预定义 dashboard 高度写死、无布局编辑器 ——
                这里高度/列数/实例都能在界面里选（原 vmui dashboard 入口仍留在上面） */}
            <MetricsCharts ctx={ctx} status={status} />

            <Card title="状态">
                <div className="flex flex-col gap-0.5">
                    <KV label="地址" value={<span className="font-mono">{status.baseUrl}</span>} />
                    <KV
                        label="vmui"
                        value={
                            <button type="button" className="font-mono underline" onClick={() => void open("vmui")}>
                                {status.vmuiUrl}
                            </button>
                        }
                    />
                    <KV label="版本" value={status.version ?? "（未下载 / 未启动）"} />
                    <KV label="保留" value={`${status.retention} · 抓取间隔 ${status.scrapeInterval}`} />
                    <KV label="数据" value={<span className="font-mono">{status.dataDir}</span>} />
                    <KV label="日志" value={<span className="font-mono">{status.logFile}</span>} />
                    {/* 自愈（账本 vm-supervise）：人要知道「它是不是被看护着、崩过几次」——
                        不然进程被 OOM kill 后悄悄拉起来，指标断档没人解释得清 */}
                    <KV
                        label="自愈"
                        value={
                            status.supervise.intent === "stopped"
                                ? "已按停（不会再自动拉起）"
                                : status.supervise.restarts === 0
                                  ? "看护中（意外退出会自动拉起）"
                                  : `看护中 · 连续重启 ${String(status.supervise.restarts)} 次` +
                                    (status.supervise.restarts >= status.supervise.maxAutoRestarts
                                        ? "（已达上限，不再自动重试）"
                                        : "")
                        }
                    />
                    {status.supervise.lastExit === null ? null : (
                        <KV
                            label="上次退出"
                            value={`${new Date(status.supervise.lastExit.at).toLocaleTimeString()} · ${status.supervise.lastExit.reason}`}
                        />
                    )}
                </div>
                {status.error !== null ? <div className="mt-1 text-[11px] text-error">{status.error}</div> : null}
            </Card>

            <Card
                title="抓取目标"
                right={`${String(targets.filter((t) => t.available).length)} / ${String(targets.length)} 可用`}
            >
                {targets.length === 0 ? (
                    <div className="text-[11px] text-on-surface-variant">
                        还没有可抓的本机实例。实例必须先暴露 <span className="font-mono">GET /metrics</span>
                        （diy2 的 P0 指标导出）；启动指标库后，dev 每次刷新都会自动探测并写入 targets。
                    </div>
                ) : (
                    <table className="w-full table-auto text-left text-[11px]">
                        <thead className="text-[10px] text-on-surface-variant">
                            <tr>
                                <th className="py-1 pr-2">实例</th>
                                <th className="py-1 pr-2">端口</th>
                                <th className="py-1 pr-2">/metrics</th>
                                <th className="py-1" />
                            </tr>
                        </thead>
                        <tbody>
                            {targets.map((target) => (
                                <tr key={target.port} className="border-t border-outline/40">
                                    <td className="py-1 pr-2">
                                        <div>{target.name}</div>
                                        <div className="font-mono text-[10px] text-on-surface-variant">
                                            {target.diyHome ?? "（无数据根）"}
                                        </div>
                                    </td>
                                    <td className="py-1 pr-2 font-mono">{target.port}</td>
                                    <td className={`py-1 pr-2 ${target.available ? "text-success" : "text-error"}`}>
                                        {target.available ? "可用" : (target.error ?? "不可用")}
                                    </td>
                                    <td className="py-1 text-right">
                                        <button
                                            type="button"
                                            className={BTN}
                                            onClick={() =>
                                                void ctx.client
                                                    .openUrl(
                                                        vmuiQueryUrl(
                                                            status,
                                                            `{instance="127.0.0.1:${String(target.port)}"}`,
                                                        ),
                                                    )
                                                    .then((res) =>
                                                        props.notify(
                                                            res.ok ? "已打开 vmui" : `打开失败：${res.reason}`,
                                                        ),
                                                    )
                                            }
                                        >
                                            查这个实例
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </Card>

            <Card title="给 agent 的入口">
                <div className="flex flex-col gap-1 text-[11px]">
                    <KV label="API" value={<span className="font-mono">{status.agent.baseUrl}</span>} />
                    <KV
                        label="即时查询"
                        value={
                            <div className="flex items-start gap-1">
                                <code className="min-w-0 flex-1 break-all rounded bg-surface-high px-1 py-0.5 font-mono text-[10px]">
                                    {status.agent.queryExample}
                                </code>
                                <button
                                    type="button"
                                    className={BTN}
                                    onClick={() => void copy(status.agent.queryExample)}
                                >
                                    复制
                                </button>
                            </div>
                        }
                    />
                    <KV
                        label="MCP"
                        value={
                            <div className="flex items-start gap-1">
                                <code className="min-w-0 flex-1 break-all rounded bg-surface-high px-1 py-0.5 font-mono text-[10px]">
                                    {status.agent.mcpEnv}
                                </code>
                                <button type="button" className={BTN} onClick={() => void copy(status.agent.mcpEnv)}>
                                    复制
                                </button>
                            </div>
                        }
                    />
                    <div className="text-[10px] text-on-surface-variant">
                        给 Prometheus MCP（或任何兼容 /api/v1 的工具）配上上面的环境变量即可查询本库； 不接 MCP 时 agent
                        可直接用「即时查询」那条 curl（**VM 必须带 time，否则会返回空**）。
                    </div>
                </div>
            </Card>
        </div>
    );
}
