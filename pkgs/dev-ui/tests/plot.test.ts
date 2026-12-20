// plot.test.ts —— u47 图形库选型落地冒烟：dev-ui 能 import @observablehq/plot 并渲染 SVG。
//
// 选型结论见 docs/chart-lib-selection.md：新分析视图用 Plot（与主仓 cost-monitor 同库同版本），
// 环境 happy-dom 即可渲染 —— 不依赖 Electron / 浏览器。
import { describe, expect, it } from "vitest";
import * as Plot from "@observablehq/plot";

describe("@observablehq/plot 接入", () => {
    it("Plot.dot 出 SVG；能从 svg.scale 拿到 invert（时间窗圈选反算的前提）", () => {
        const t0 = Date.UTC(2026, 11, 19, 0, 0, 0);
        const rows = [
            { at: new Date(t0), cost: 0.1 },
            { at: new Date(t0 + 60_000), cost: 0.4 },
            { at: new Date(t0 + 120_000), cost: 0.2 },
        ];
        const svg = Plot.plot({
            width: 320,
            height: 120,
            marks: [Plot.dot(rows, { x: "at", y: "cost" })],
        }) as SVGSVGElement & { scale?: (name: string) => { invert(v: number): unknown } | undefined };

        expect(svg.tagName.toLowerCase()).toBe("svg");
        expect(svg.querySelectorAll("circle").length).toBe(3);

        // cost-monitor 的 brush 就是靠这个把鼠标像素反算成数据域（charts.tsx 的 PlotSvg.scale）。
        // 注意：x 必须是连续（时间/数值）标度才有 invert；barY 的 band 标度没有。
        const x = svg.scale?.("x");
        expect(typeof x?.invert).toBe("function");
        const left = Number(x?.invert(0));
        const right = Number(x?.invert(320));
        expect(right).toBeGreaterThan(left);
    });
});
