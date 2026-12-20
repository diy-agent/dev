// analysis.test.tsx —— 「分析」页（u46）的纯函数 + 意图测试。
//
// 纯函数：分钟桶 / 按维度花费 / 模型特点（$/Mtok、分位、错误、实例分布）/ provider → model 流向。
// 意图测试：真 AnalysisPage + 真 client（page 桥被脚本化），看用户看到什么、点什么。
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ActivityRow, CommandSession, DevSnapshot, EventsSnapshot } from "@diy-agent/dev-core/shared";
import { AnalysisPage, costBy, minuteBuckets, modelStats, percentile, providerModelLinks } from "../src/analysis.js";
import { createDevClient, type PageBridge } from "../src/client.js";
import { SlotRegistry } from "../src/slots.js";
import { SnapshotStore } from "../src/store.js";

function row(over: Partial<ActivityRow>): ActivityRow {
    const ts = over.ts ?? Date.UTC(2026, 11, 19, 12, 0, 0);
    return {
        ts,
        time: new Date(ts).toISOString(),
        minute: "12:00",
        instance: "diy2.prod",
        app: "diy2",
        launch: "prod",
        worktree: null,
        port: 5192,
        kind: "llm",
        span: "diy2.llm.request",
        status: "ok",
        durationMs: 1000,
        model: "model-a",
        provider: "provider-a",
        ttfbMs: 200,
        inputTokens: 1000,
        outputTokens: 100,
        cost: 0.01,
        tool: null,
        brief: null,
        finishReason: "stop",
        turnId: null,
        chatId: null,
        requestBytes: null,
        rpcMethod: null,
        traceId: "t1",
        spanId: "s1",
        parentSpanId: null,
        ...over,
    };
}

const ROWS: readonly ActivityRow[] = [
    row({ ts: Date.UTC(2026, 11, 19, 12, 0, 10), instance: "diy2.prod", model: "model-a", cost: 0.02, durationMs: 1000 }),
    row({ ts: Date.UTC(2026, 11, 19, 12, 0, 20), instance: "diy2.prod", model: "model-a", cost: 0.02, durationMs: 3000 }),
    row({
        ts: Date.UTC(2026, 11, 19, 12, 0, 30),
        instance: "diy2.lab",
        model: "model-b",
        provider: "provider-b",
        cost: 0.10,
        inputTokens: 2000,
        outputTokens: 500,
        durationMs: 9000,
        status: "error",
    }),
    row({ ts: Date.UTC(2026, 11, 19, 12, 0, 40), instance: "diy2.lab", kind: "tool", span: "diy2.tool.read", model: null, provider: null, cost: null, inputTokens: null, outputTokens: null }),
];

describe("analysis 纯函数", () => {
    it("minuteBuckets 按「分钟 × 实例」聚合花费并排序", () => {
        const buckets = minuteBuckets(ROWS);
        expect(buckets.length).toBe(2);
        const prod = buckets.find((b) => b.instance === "diy2.prod");
        expect(prod?.cost).toBeCloseTo(0.04);
        expect(prod?.n).toBe(2);
        const lab = buckets.find((b) => b.instance === "diy2.lab");
        expect(lab?.n).toBe(2); // llm + tool 都算行数
    });

    it("costBy 按 model 聚合花费与 token；空值归「(未知)」", () => {
        const slices = costBy(ROWS, "model");
        expect(slices[0]?.key).toBe("model-b");
        expect(slices[0]?.cost).toBeCloseTo(0.1);
        expect(slices[1]?.key).toBe("model-a");
        expect(slices[2]?.key).toBe("(未知)");
    });

    it("modelStats 汇总次数 / 花费 / $/Mtok / 分位 / 错误 / 实例分布", () => {
        const stats = modelStats(ROWS);
        expect(stats.map((s) => s.model)).toEqual(["model-b", "model-a"]);
        const a = stats.find((s) => s.model === "model-a");
        expect(a?.n).toBe(2);
        expect(a?.cost).toBeCloseTo(0.04);
        expect(a?.usdPerMtok).toBeCloseTo((0.04 / 2200) * 1_000_000, 4);
        expect(a?.p50).toBe(2000);
        expect(a?.errors).toBe(0);
        expect(a?.instances).toEqual([["diy2.prod", 2]]);
        const b = stats.find((s) => s.model === "model-b");
        expect(b?.errors).toBe(1);
        expect(b?.instances).toEqual([["diy2.lab", 1]]);
    });

    it("percentile 线性插值；空数组回 0", () => {
        expect(percentile([], 0.5)).toBe(0);
        expect(percentile([10], 0.9)).toBe(10);
        expect(percentile([10, 20], 0.5)).toBe(15);
        expect(percentile([0, 10, 20], 0.9)).toBeCloseTo(18);
    });

    it("providerModelLinks 出 provider → model 的花费带宽", () => {
        const links = providerModelLinks(ROWS);
        expect(links[0]).toEqual({ provider: "provider-b", model: "model-b", cost: 0.1, n: 1 });
        expect(links.some((l) => l.provider === "provider-a" && l.model === "model-a")).toBe(true);
    });
});

describe("分析页（意图）", () => {
    function mount(rows: readonly ActivityRow[]) {
        const snap: EventsSnapshot = {
            at: Date.UTC(2026, 11, 19, 12, 1, 0),
            since: Date.UTC(2026, 11, 19, 11, 31, 0),
            rows,
            sources: [],
            truncated: false,
        };
        const bridge: PageBridge = {
            async invoke(_pageId, method) {
                if (method === "eventsRows") return snap;
                throw new Error(`测试没给 handler：${method}`);
            },
        };
        const ctx = {
            store: new SnapshotStore<DevSnapshot | null>(null),
            session: new SnapshotStore<CommandSession | null>(null),
            slots: new SlotRegistry(),
            client: createDevClient(bridge, "dev"),
        };
        return render(<AnalysisPage ctx={ctx} />);
    }

    it("花费视图：显示跨实例汇总，并列出实例过滤按钮", async () => {
        mount(ROWS);
        await screen.findByText(/4 行 · 2 个实例/);
        expect(screen.getByRole("button", { name: "diy2.prod" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "diy2.lab" })).toBeTruthy();
        expect(screen.getByText("花费构成 · 按 model（点柱过滤）")).toBeTruthy();
        expect(screen.getByText("归因流向 · provider → model（点带过滤）")).toBeTruthy();
        // 四张图都真的渲染出来了（Plot 的 svg / 手写流向 / 时间窗 overlay）
        await screen.findByTestId("analysis-time-overlay");
        await screen.findByTestId("analysis-bars");
        await screen.findByTestId("analysis-scatter");
        await screen.findByTestId("analysis-flow");
        expect(document.querySelectorAll("[data-testid='analysis-flow'] path[data-flow-link]").length).toBeGreaterThan(0);
    });

    it("点实例过滤：汇总行数随之收窄；再点「全部」恢复", async () => {
        mount(ROWS);
        await screen.findByText(/4 行 · 2 个实例/);
        fireEvent.click(screen.getByRole("button", { name: "diy2.lab" }));
        await screen.findByText(/花费 \$0\.1000 · 1 次 llm/);
        fireEvent.click(screen.getByRole("button", { name: "全部" }));
        await screen.findByText(/花费 \$0\.1400 · 3 次 llm/);
    });

    it("切「模型特点」：表里列出 model / $/Mtok / 错误数", async () => {
        mount(ROWS);
        await screen.findByText(/4 行 · 2 个实例/);
        fireEvent.click(screen.getByRole("button", { name: "模型特点" }));
        await screen.findByText("model-a");
        expect(screen.getByText("model-b")).toBeTruthy();
        expect(screen.getByText("$/Mtok")).toBeTruthy();
        // model-b 有一次错误
        expect(screen.getByText("model-b").closest("tr")?.textContent).toContain("1");
    });
});
