// events.test.ts —— 事件流数据出口（跨实例调用级明细）。
//
// 判据：
//   E1 span 摊平成行：llm 请求的 model / provider / tokens / cost / ttfb / chat / turn 列都在
//   E2 归类：llm / tool / step / turn / compact / rpc / other；工具 brief 带出来
//   E3 增量读：追加新行只多出新行（不重复）；半行 / 坏行跳过不炸
//   E4 轮转：同名文件变小（被换成新文件）→ 从头重读，原行不重复
//   E5 窗口 / limit / 多实例筛选：只返窗口内、按 ts 升序、sources 报每个实例读到的行数

import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EventsManager, activityRowOf, kindOfSpan } from "../src/events.js";
import type { EventsTarget } from "../src/events.js";

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "dev-events-"));
    mkdirSync(join(home, "log", "trace"), { recursive: true });
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

function dateStamp(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function tracePath(h = home, day = dateStamp(Date.now())): string {
    return join(h, "log", "trace", `${day}.jsonl`);
}

function spanLine(span: Record<string, unknown>): string {
    return `${JSON.stringify(span)}\n`;
}

const NOW = () => new Date().toISOString();

function llmSpan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        at: NOW(),
        trace_id: "t1",
        span_id: "s1",
        name: "diy2.llm.request",
        duration_ms: 4200,
        status: "unset",
        attrs: {
            "gen_ai.request.model": "deepseek-v4.1-flash",
            "gen_ai.provider.name": "opencode-go.chat",
            "gen_ai.usage.input_tokens": 100,
            "gen_ai.usage.output_tokens": 20,
            "gen_ai.usage.cost": 0.01,
            "diy2.llm.ttfb_ms": 300,
            "gen_ai.conversation.id": "chat-1",
            "diy2.turn.id": "turn-1",
            "diy2.tool.brief": "__undefined__",
        },
        ...overrides,
    };
}

function target(overrides: Partial<EventsTarget> = {}): EventsTarget {
    return {
        home,
        name: "diy2.prod",
        app: "diy2",
        launch: "prod",
        worktree: "/repo/diy",
        port: 5192,
        ...overrides,
    };
}

describe("E1/E2 span 摊平", () => {
    it("llm 请求的列都在", () => {
        const row = activityRowOf(llmSpan(), {
            instance: "diy2.prod",
            app: "diy2",
            launch: "prod",
            worktree: "/repo/diy",
            port: 5192,
        });
        expect(row).not.toBeNull();
        expect(row?.kind).toBe("llm");
        expect(row?.span).toBe("diy2.llm.request");
        expect(row?.model).toBe("deepseek-v4.1-flash");
        expect(row?.provider).toBe("opencode-go.chat");
        expect(row?.inputTokens).toBe(100);
        expect(row?.outputTokens).toBe(20);
        expect(row?.cost).toBe(0.01);
        expect(row?.ttfbMs).toBe(300);
        expect(row?.durationMs).toBe(4200);
        expect(row?.chatId).toBe("chat-1");
        expect(row?.turnId).toBe("turn-1");
        expect(row?.instance).toBe("diy2.prod");
        expect(row?.port).toBe(5192);
    });

    it("工具 span 带 brief；rpc / step / turn 各有归类", () => {
        const meta = { instance: "x", app: null, launch: null, worktree: null, port: null };
        const tool = activityRowOf(
            {
                at: NOW(),
                trace_id: "t2",
                span_id: "s2",
                name: "diy2.tool.bash",
                duration_ms: 1500,
                attrs: { "diy2.tool.name": "bash", "diy2.tool.brief": "回测①" },
            },
            meta,
        );
        expect(tool?.kind).toBe("tool");
        expect(tool?.tool).toBe("bash");
        expect(tool?.brief).toBe("回测①");
        expect(kindOfSpan("diy2.step")).toBe("step");
        expect(kindOfSpan("diy2.turn")).toBe("turn");
        expect(kindOfSpan("diy2.compact")).toBe("compact");
        expect(kindOfSpan("diy2.rpc")).toBe("rpc");
        expect(kindOfSpan("weird")).toBe("other");
        expect(activityRowOf({ at: NOW(), name: "" }, meta)).toBeNull();
        expect(activityRowOf({ at: "not a date", name: "x" }, meta)).toBeNull();
    });
});

describe("E3/E4/E5 增量 / 轮转 / 窗口", () => {
    it("追加新行只多出新行；坏行与半行不影响", async () => {
        writeFileSync(tracePath(), spanLine(llmSpan()) + "{broken\n" + JSON.stringify(llmSpan({ span_id: "s2" })).slice(0, 40));
        const manager = new EventsManager();
        const first = await manager.snapshot([target()]);
        expect(first.rows).toHaveLength(1);
        // 把半行补完（上一条只写了 40 个字符的前缀，这里接着写完整不含换行的片段）
        const partialRest = JSON.stringify(llmSpan({ span_id: "s2" })).slice(40) + "\n";
        appendFileSync(tracePath(), partialRest + spanLine(llmSpan({ span_id: "s3", name: "diy2.tool.bash" })));
        const second = await manager.snapshot([target()]);
        expect(second.rows).toHaveLength(3);
        expect(second.rows.map((row) => row.spanId)).toEqual(["s1", "s2", "s3"]);
        // 再拉一次（没有新字节）不重复
        const third = await manager.snapshot([target()]);
        expect(third.rows).toHaveLength(3);
    });

    it("轮转（旧文件改名 .1、新文件从 0 开始）不产生重复行", async () => {
        writeFileSync(tracePath(), spanLine(llmSpan({ span_id: "s1" })));
        const manager = new EventsManager();
        expect((await manager.snapshot([target()])).rows).toHaveLength(1);
        renameSync(tracePath(), `${tracePath()}.1`);
        writeFileSync(tracePath(), spanLine(llmSpan({ span_id: "s2" })));
        const after = await manager.snapshot([target()]);
        expect(after.rows.map((row) => row.spanId)).toEqual(["s1", "s2"]);
    });

    it("窗口过滤 + limit 截断保留最新；sources 报每个实例行数", async () => {
        const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
        const lines =
            spanLine(llmSpan({ at: old, span_id: "old" })) +
            spanLine(llmSpan({ at: NOW(), span_id: "a" })) +
            spanLine(llmSpan({ at: NOW(), span_id: "b" })) +
            spanLine(llmSpan({ at: NOW(), span_id: "c" }));
        writeFileSync(tracePath(), lines);
        const manager = new EventsManager();
        const snap = await manager.snapshot([target()], { windowMin: 30, limit: 2 });
        expect(snap.rows.map((row) => row.spanId)).not.toContain("old");
        expect(snap.rows).toHaveLength(2);
        expect(snap.truncated).toBe(true);
        expect(snap.sources).toHaveLength(1);
        expect(snap.sources[0]?.rows).toBe(2);
        expect(snap.sources[0]?.files).toBe(1);
    });

    it("多个实例（不同 home）都能被同一份快照读到", async () => {
        const home2 = mkdtempSync(join(tmpdir(), "dev-events-2-"));
        mkdirSync(join(home2, "log", "trace"), { recursive: true });
        writeFileSync(tracePath(), spanLine(llmSpan({ span_id: "p1" })));
        writeFileSync(tracePath(home2), spanLine(llmSpan({ span_id: "l1" })));
        try {
            const manager = new EventsManager();
            const snap = await manager.snapshot([
                target(),
                target({ home: home2, name: "diy2.lab", launch: "lab", port: 50190 }),
            ]);
            expect(snap.rows.map((row) => row.instance).sort()).toEqual(["diy2.lab", "diy2.prod"]);
            expect(snap.sources).toHaveLength(2);
        } finally {
            rmSync(home2, { recursive: true, force: true });
        }
    });
});
