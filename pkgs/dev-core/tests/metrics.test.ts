import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
    MetricsManager,
    checksumOf,
    dashboardMatcherOf,
    filterDashboardExpr,
    renderScrapeConfig,
    restartDelayMs,
    renderTargetsJson,
    targetsOfRecords,
    targetsOfSnapshot,
    vmAssetName,
    vmChecksumUrl,
    vmDownloadUrl,
} from "../src/metrics.js";
import type { DevSnapshot, MetricsTargetInput } from "../src/shared.js";
import type { InstanceRecordLite } from "../src/instances.js";

const record = (patch: Partial<InstanceRecordLite> = {}): InstanceRecordLite => ({
    pid: 1234,
    app: "diy2",
    launch: "lab",
    worktree: "/repo/diy.worktrees/x",
    name: null,
    mode: "source",
    port: 58354,
    diyHome: "/repo/run/diy2/lab",
    variant: "lab",
    env: "development",
    argv: [],
    cwd: "/repo",
    startedAt: "2026-11-28T10:00:00.000+0800",
    updatedAt: "2026-11-28T10:00:01.000+0800",
    parents: [],
    ...patch,
});

const target = (patch: Partial<MetricsTargetInput> = {}): MetricsTargetInput => ({
    port: 58354,
    name: "diy2.lab",
    app: "diy2",
    launch: "lab",
    worktree: "/repo/diy.worktrees/x",
    diyHome: "/repo/run/diy2/lab",
    pid: 1234,
    ...patch,
});

describe("vmAssetName / URL", () => {
    it("macOS x64 / arm64 与 linux 的资产名", () => {
        expect(vmAssetName("darwin", "x64", "v1.157.0")).toBe("victoria-metrics-darwin-amd64-v1.157.0.tar.gz");
        expect(vmAssetName("darwin", "arm64", "v1.157.0")).toBe("victoria-metrics-darwin-arm64-v1.157.0.tar.gz");
        expect(vmAssetName("linux", "x64", "v1.157.0")).toBe("victoria-metrics-linux-amd64-v1.157.0.tar.gz");
    });

    it("不支持的平台要报错，不许静默退化", () => {
        expect(() => vmAssetName("win32", "x64")).toThrow(/不支持/);
    });

    it("下载地址与 checksum 地址同源", () => {
        const asset = "victoria-metrics-darwin-amd64-v1.157.0.tar.gz";
        expect(vmDownloadUrl(asset)).toContain("/releases/download/v1.157.0/");
        expect(vmChecksumUrl(asset)).toContain("_checksums.txt");
        expect(vmChecksumUrl(asset)).not.toContain(".tar.gz_checksums");
    });
});

describe("checksumOf", () => {
    it("按文件名取 sha256，取不到 = null", () => {
        const text = ["aaa  victoria-metrics-darwin-amd64-v1.157.0.tar.gz", "bbb  victoria-metrics-prod"].join("\n");
        expect(checksumOf(text, "victoria-metrics-darwin-amd64-v1.157.0.tar.gz")).toBe("aaa");
        expect(checksumOf(text, "missing")).toBeNull();
    });
});

describe("renderScrapeConfig", () => {
    it("引号包裹路径（空格 / 单引号都能安全进 YAML）", () => {
        const yaml = renderScrapeConfig("/tmp/a b/it's/targets.json", "5s");
        expect(yaml).toContain("scrape_interval: 5s");
        expect(yaml).toContain("file_sd_configs");
        expect(yaml).toContain("/tmp/a b/it''s/targets.json");
    });
});

describe("renderTargetsJson", () => {
    it("只放 127.0.0.1 目标，标签用短名", () => {
        const json = renderTargetsJson([target()]);
        const groups = JSON.parse(json) as Array<{ targets: string[]; labels: Record<string, string> }>;
        expect(groups[0]?.targets).toEqual(["127.0.0.1:58354"]);
        expect(groups[0]?.labels["app"]).toBe("diy2");
        expect(groups[0]?.labels["launch"]).toBe("lab");
        expect(groups[0]?.labels["worktree"]).toBe("x");
        // 展示名不进标签：同一实例两套名字会拆成两条 series
        expect(groups[0]?.labels["instance_name"]).toBeUndefined();
    });

    it("空列表 = 空数组（VM 不会抓到任何东西，但配置合法）", () => {
        expect(JSON.parse(renderTargetsJson([]))).toEqual([]);
    });
});

describe("targetsOfRecords", () => {
    it("没有端口的实例不产生目标", () => {
        expect(targetsOfRecords([record({ port: null })])).toEqual([]);
    });

    it("名字带实例自报名；数据根 / worktree 原样保留", () => {
        const [item] = targetsOfRecords([record({ name: "我的 lab" })]);
        expect(item?.name).toBe("diy2.lab · 我的 lab");
        expect(item?.diyHome).toBe("/repo/run/diy2/lab");
        expect(item?.worktree).toBe("/repo/diy.worktrees/x");
    });
});

describe("targetsOfSnapshot", () => {
    it("launch 实例优先于 external，同端口只留一条", () => {
        const snapshot = {
            launches: [
                {
                    app: "diy2",
                    launch: "lab",
                    worktree: "/repo/diy.worktrees/x",
                    home: "/repo/run/diy2/lab",
                    runtime: null,
                    instances: [{ pid: 1, name: "lab-a", port: 58354, diyHome: "/repo/run/diy2/lab" }],
                },
            ],
            externals: [
                {
                    pid: 2,
                    app: "diy2",
                    launch: "lab",
                    diyHome: "/other",
                    worktree: null,
                    port: 58354,
                },
            ],
        } as unknown as DevSnapshot;
        const items = targetsOfSnapshot(snapshot);
        expect(items).toHaveLength(1);
        expect(items[0]?.name).toBe("diy2.lab · lab-a");
        expect(items[0]?.pid).toBe(1);
    });
});

describe("restartDelayMs（自愈退避）", () => {
    it("1s 起、翻倍、封顶 60s", () => {
        expect(restartDelayMs(1)).toBe(1000);
        expect(restartDelayMs(2)).toBe(2000);
        expect(restartDelayMs(3)).toBe(4000);
        expect(restartDelayMs(6)).toBe(32_000);
        expect(restartDelayMs(7)).toBe(60_000); // 64s > 上限
        expect(restartDelayMs(20)).toBe(60_000);
    });

    it("非法输入（0 / 负数）按第 1 次算，不返回 0 延迟", () => {
        expect(restartDelayMs(0)).toBe(1000);
        expect(restartDelayMs(-3)).toBe(1000);
    });
});

describe("dashboard 实例过滤（每实例一份过滤版 dashboard）", () => {
    it("matcher 用 targets.json 同一套标签（worktree 取 basename）", () => {
        expect(dashboardMatcherOf(target())).toBe('{app="diy2", launch="lab", worktree="x"}');
    });

    it("filterDashboardExpr 给每个指标名插 matcher，by(...) 里的标签不动", () => {
        const matcher = '{app="diy2", launch="lab"}';
        expect(filterDashboardExpr("max by (instance) (diy2_event_loop_lag_max)", matcher)).toBe(
            'max by (instance) (diy2_event_loop_lag_max{app="diy2", launch="lab"})',
        );
        expect(
            filterDashboardExpr("sum by (verdict) (increase(diy2_event_loop_blocked_total[5m]))", matcher),
        ).toBe('sum by (verdict) (increase(diy2_event_loop_blocked_total{app="diy2", launch="lab"}[5m]))');
        expect(filterDashboardExpr("diy2_event_loop_cpu_ratio", "")).toBe("diy2_event_loop_cpu_ratio");
    });

});

describe("overviewPanels（自绘观测页的 panel 清单）", () => {
    it("从 dashboards/diy2-overview.json 读出 13 个 panel，不传 port 时 expr 原样", async () => {
        const dashboardsDir = fileURLToPath(new URL("../dashboards", import.meta.url));
        const manager = new MetricsManager({ rootDir: "/tmp/diy-metrics-test-unused", dashboardsDir });
        const result = await manager.overviewPanels();
        expect(result.title).toBe("diy2 性能总览");
        expect(result.panels).toHaveLength(13);
        expect(result.panels[0]?.exprs[0]).toBe("max by (instance) (diy2_event_loop_lag_max)");
        // 最后一栏是系统维护任务耗时（2026-12-18）：图上能看见清理任务占住事件循环的那一下
        expect(result.panels[12]?.exprs).toContain("diy2_maintenance_job_duration_seconds");
    });
});
