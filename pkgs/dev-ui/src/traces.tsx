/**
 * traces.tsx —— dev 的「调用链」页：本机调用链库（Jaeger v2）的开关 / 链接 / 状态。
 *
 * 只做投影：状态与动作全在主进程（dev-page 的 TracesManager），这里不 spawn、不读盘。
 * UI 目标：
 *   · 一眼看到 Jaeger 是否在跑、UI / OTLP / API 地址在哪
 *   · 一键打开 Jaeger UI（搜索页按 service 筛：`diy2-<launch>`）
 *   · 给 agent 的入口（OTLP 端点 + 可直接粘的 curl）
 */
import { useCallback, useEffect, useState } from "react";
import type { TracesStatus } from "@diy-agent/dev-core/shared";
import { BTN, Card, KV, type UiContext } from "./app.js";
import { LocalTraces } from "./local-traces.js";

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function TracesPage(props: { ctx: UiContext; notify: (text: string) => void }) {
    const { ctx } = props;
    const [status, setStatus] = useState<TracesStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    /** Jaeger 里已有数据的 service（看没有 `diy2-*` = 没实例在推 span） */
    const [services, setServices] = useState<readonly string[]>([]);
    const [servicesError, setServicesError] = useState<string | null>(null);

    const load = useCallback(async (): Promise<void> => {
        try {
            setStatus(await ctx.client.traces.status());
            setError(null);
        } catch (e: unknown) {
            setError(errorText(e));
        }
    }, [ctx.client]);

    useEffect(() => {
        let alive = true;
        const tick = async (): Promise<void> => {
            try {
                const next = await ctx.client.traces.status();
                if (alive) {
                    setStatus(next);
                    setError(null);
                }
            } catch (e: unknown) {
                if (alive) setError(errorText(e));
            }
            try {
                const listed = await ctx.client.traces.services();
                if (alive) {
                    setServices(listed.services);
                    setServicesError(listed.error ?? null);
                }
            } catch (e: unknown) {
                if (alive) setServicesError(errorText(e));
            }
        };
        void tick();
        const timer = setInterval(() => void tick(), 2000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [ctx.client]);

    const act = async (label: string, fn: () => Promise<TracesStatus | void>): Promise<void> => {
        setBusy(label);
        try {
            const next = await fn();
            if (next !== undefined) setStatus(next);
            setError(null);
        } catch (e: unknown) {
            setError(errorText(e));
        } finally {
            setBusy(null);
        }
    };

    const open = async (which: "ui" | "otlp" | "data" | "log"): Promise<void> => {
        try {
            const result = await ctx.client.traces.open(which);
            props.notify(result.ok ? "已打开" : `打开失败：${result.reason}`);
        } catch (e: unknown) {
            props.notify(`打开失败：${errorText(e)}`);
        }
    };

    /** 按 service 直接打开 Jaeger Search（看那个 service 的 trace 列表） */
    const openService = async (name: string): Promise<void> => {
        if (status === null) return;
        try {
            const url = `${status.uiUrl}?service=${encodeURIComponent(name)}&lookback=1h`;
            const result = await ctx.client.openUrl(url);
            if (result.ok === false) props.notify(`打开失败：${result.reason}`);
        } catch (e: unknown) {
            props.notify(`打开失败：${errorText(e)}`);
        }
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
                {error === null ? "读取调用链库状态…" : `读取失败：${error}`}
            </div>
        );
    }

    const diy2Services = services.filter((name) => name.startsWith("diy2-"));
    const diag2None = diy2Services.length === 0;
    const prodHint = `OTEL_EXPORTER_OTLP_ENDPOINT=${status.otlpHttpUrl} OTEL_SERVICE_NAME=diy2-prod diy2 web --restart`;

    return (
        <div className="flex h-full flex-col gap-2 overflow-auto p-2">
            <div className="flex items-baseline gap-2">
                <h1 className="text-[14px] font-medium">本机调用链库</h1>
                <span className="text-[11px] text-on-surface-variant">
                    Jaeger v2 · 接收本机实例推来的 OTLP span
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
                    onClick={() => void act("启动调用链库", () => ctx.client.traces.start())}
                >
                    {busy === "启动调用链库" ? "启动中…" : "启动"}
                </button>
                <button
                    type="button"
                    className={BTN}
                    disabled={busy !== null || !status.running}
                    onClick={() => void act("停止调用链库", () => ctx.client.traces.stop())}
                >
                    {busy === "停止调用链库" ? "停止中…" : "停止"}
                </button>
                <button type="button" className={BTN} onClick={() => void open("ui")}>
                    打开 Jaeger UI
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

            <Card title="状态">
                <div className="flex flex-col gap-0.5">
                    <KV
                        label="Jaeger UI"
                        value={
                            <button type="button" className="font-mono underline" onClick={() => void open("ui")}>
                                {status.uiUrl}
                            </button>
                        }
                    />
                    <KV label="OTLP HTTP" value={<span className="font-mono">{status.otlpHttpUrl}</span>} />
                    <KV label="OTLP gRPC" value={<span className="font-mono">{status.otlpGrpcUrl}</span>} />
                    <KV label="API" value={<span className="font-mono">{status.apiUrl}</span>} />
                    <KV label="版本" value={status.version ?? "（未下载 / 未启动）"} />
                    <KV label="数据" value={<span className="font-mono">{status.dataDir}</span>} />
                    <KV label="日志" value={<span className="font-mono">{status.logFile}</span>} />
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

            <LocalTraces ctx={ctx} />

            <Card title="Jaeger（可选外送）里的 service">
                <div className="flex flex-col gap-1 text-[11px]">
                    {services.length === 0 ? (
                        <div className="text-on-surface-variant">
                            {servicesError === null ? "还没有任何 service 上报过数据" : `读取失败：${servicesError}`}
                        </div>
                    ) : (
                        <div className="flex flex-wrap items-center gap-1">
                            {services.map((name) => (
                                <button
                                    key={name}
                                    type="button"
                                    className={`${BTN} ${name.startsWith("diy2-") ? "" : "opacity-70"}`}
                                    title={name.startsWith("diy2-") ? "打开这个 service 的 trace 列表" : "非 diy2 实例（如 jaeger 自身）"}
                                    onClick={() => void openService(name)}
                                >
                                    {name}
                                    {name.startsWith("diy2-") ? "" : "（非 diy2）"}
                                </button>
                            ))}
                        </div>
                    )}
                    {diag2None ? (
                        <div className="rounded border border-outline/60 p-1 text-on-surface-variant">
                            列表里没有 <span className="font-mono">diy2-*</span> —— 不影响看 trace：本机 trace 直接读
                            <span className="font-mono"> &lt;home&gt;/log/trace/*.jsonl</span>（见上方「本机 trace」）；
                            Jaeger 只是**可选外送**（要往外推才需要 OTLP env）。
                            <div className="mt-0.5">
                                如果想让 Jaeger 也收到：用 dev 启动器起的 launch 会自动注入{' '}
                                <span className="font-mono">OTEL_EXPORTER_OTLP_ENDPOINT</span> +{' '}
                                <span className="font-mono">OTEL_SERVICE_NAME=diy2-&lt;launch&gt;</span>；
                                手工起的（如 prod <span className="font-mono">diy2 web --restart</span>）需重启时带：
                            </div>
                            <div className="mt-1 flex items-start gap-1">
                                <code className="min-w-0 flex-1 break-all rounded bg-surface-high px-1 py-0.5 font-mono text-[10px]">
                                    {prodHint}
                                </code>
                                <button type="button" className={BTN} onClick={() => void copy(prodHint)}>
                                    复制
                                </button>
                            </div>
                        </div>
                    ) : null}
                </div>
            </Card>

            <Card title="怎么看">
                <div className="flex flex-col gap-0.5 text-[11px]">
                    <div>
                        打开 Jaeger UI 后，Search 页的 <span className="font-mono">Service</span> 选{' '}
                        <span className="font-mono">diy2-&lt;launch&gt;</span>（dev 拉起实例时注入的{' '}
                        <span className="font-mono">OTEL_SERVICE_NAME</span>），就能按 trace 看瀑布。
                    </div>
                    <div>
                        实例的 trace 同时落在 <span className="font-mono">&lt;diy2 home&gt;/log/trace/*.jsonl</span>，
                        可以 <span className="font-mono">grep trace_id</span> 反查再粘回 Jaeger。
                    </div>
                    <div>
                        span 树：<span className="font-mono">diy2.turn</span> →{' '}
                        <span className="font-mono">diy2.step</span> →{' '}
                        <span className="font-mono">diy2.llm.request</span> /{' '}
                        <span className="font-mono">diy2.tool.&lt;名&gt;</span>，另有{' '}
                        <span className="font-mono">diy2.compact</span>。
                    </div>
                </div>
            </Card>

            <Card title="给 agent 的入口">
                <div className="flex flex-col gap-1 text-[11px]">
                    <KV
                        label="OTLP"
                        value={
                            <div className="flex items-start gap-1">
                                <code className="min-w-0 flex-1 break-all rounded bg-surface-high px-1 py-0.5 font-mono text-[10px]">
                                    {status.agent.otlpHttpUrl}
                                </code>
                                <button
                                    type="button"
                                    className={BTN}
                                    onClick={() => void copy(status.agent.otlpHttpUrl)}
                                >
                                    复制
                                </button>
                            </div>
                        }
                    />
                    <KV
                        label="查询"
                        value={
                            <div className="flex items-start gap-1">
                                <code className="min-w-0 flex-1 break-all rounded bg-surface-high px-1 py-0.5 font-mono text-[10px]">
                                    {status.agent.curlExample}
                                </code>
                                <button type="button" className={BTN} onClick={() => void copy(status.agent.curlExample)}>
                                    复制
                                </button>
                            </div>
                        }
                    />
                </div>
            </Card>
        </div>
    );
}
