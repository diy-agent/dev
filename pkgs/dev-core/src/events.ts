// events.ts —— 事件流数据出口：把各实例本地 trace jsonl 里的 span 摊平成「一行一个调用」。
//
// 给 dev「运转」页（Perspective）用的跨实例、可筛选、实时更新的明细数据：
//   · 为什么读本地 trace jsonl 而不是 VictoriaMetrics：VM 只有聚合指标，没有「这一次请求
//     是哪个 model、多少 token、花了多少钱」；请求级明细在 diy2 的 trace 落盘里
//     （`<home>/log/trace/<日期>.jsonl`，span 属性见 diy2 的 tracing 埋点）。
//   · 为什么增量读：trace 文件只增不改（按天 / 按大小轮转），只要记住每个文件的字节偏移，
//     每次只看新 append 的行 —— 页面 2s 轮询也不重读几 MB。
//   · 轮转（`xxx.jsonl` → `xxx.jsonl.1`）会让同名文件变小：发现 size < offset 就从头重读，
//     行按「实例 + trace_id + span_id」去重（重读不会造出重复行）。

import { readdirSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import type { ActivityRow, EventsQueryInput, EventsSnapshot, EventsSource } from "./shared.js";

export interface EventsTarget {
    readonly home?: string | null;
    readonly name?: string | null;
    readonly app?: string | null;
    readonly launch?: string | null;
    readonly worktree?: string | null;
    readonly port?: number | null;
}

const DEFAULT_WINDOW_MIN = 30;
const MAX_WINDOW_MIN = 24 * 60;
const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 50000;
/** 内存里最多留这么多行（超了丢最旧的；一个 6MB 的日文件 ≈ 4k 行） */
const MAX_KEPT_ROWS = 20000;

/** trace 文件名：`YYYY-MM-DD.jsonl` 或轮转后的 `.jsonl.N` */
const TRACE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl(?:\.\d+)?$/;

interface Cursor {
    offset: number;
    rest: Buffer;
    /** 文件 inode：轮转 / 重建之后同名文件会变成另一个 inode（大小可能碰巧一样） */
    ino: number;
}

interface InstanceMeta {
    readonly instance: string;
    readonly app: string | null;
    readonly launch: string | null;
    readonly worktree: string | null;
    readonly port: number | null;
}

function strOrNull(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

function numOrNull(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function firstStr(attrs: Record<string, unknown>, keys: readonly string[]): string | null {
    for (const key of keys) {
        const value = attrs[key];
        if (typeof value === "string" && value !== "") return value;
    }
    return null;
}

function firstNum(attrs: Record<string, unknown>, keys: readonly string[]): number | null {
    for (const key of keys) {
        const value = attrs[key];
        if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return null;
}

/** span 名 → 归类（几大类：llm / tool / step / turn / compact / rpc / other） */
export function kindOfSpan(name: string): string {
    if (name === "diy2.llm.request" || name === "diy2.llm.stream") return "llm";
    if (name.startsWith("diy2.tool.")) return "tool";
    if (name === "diy2.step") return "step";
    if (name === "diy2.turn") return "turn";
    if (name === "diy2.compact") return "compact";
    if (name.startsWith("diy2.rpc")) return "rpc";
    return "other";
}

/**
 * 一条 span（trace jsonl 的一行）→ 一行 ActivityRow；认不出（不是对象 / 缺 name / at 解析不了）就 null。
 */
export function activityRowOf(raw: unknown, meta: InstanceMeta): ActivityRow | null {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const span = raw as Record<string, unknown>;
    const name = span["name"];
    if (typeof name !== "string" || name === "") return null;
    const traceId = strOrNull(span["trace_id"]) ?? "";
    const spanId = strOrNull(span["span_id"]) ?? "";
    const at = typeof span["at"] === "string" ? Date.parse(span["at"]) : Number.NaN;
    if (!Number.isFinite(at)) return null;
    const attrsRaw = span["attrs"];
    const attrs: Record<string, unknown> =
        attrsRaw !== null && typeof attrsRaw === "object" && !Array.isArray(attrsRaw)
            ? (attrsRaw as Record<string, unknown>)
            : {};
    const date = new Date(at);
    return {
        ts: at,
        time: date.toISOString(),
        minute: `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`,
        instance: meta.instance,
        app: meta.app,
        launch: meta.launch,
        worktree: meta.worktree,
        port: meta.port,
        kind: kindOfSpan(name),
        span: name,
        status: strOrNull(span["status"]) ?? "unset",
        durationMs: numOrNull(span["duration_ms"]) ?? 0,
        model: firstStr(attrs, ["gen_ai.request.model", "diy2.llm.model"]),
        provider: firstStr(attrs, ["gen_ai.provider.name", "diy2.llm.provider"]),
        ttfbMs: firstNum(attrs, ["diy2.llm.ttfb_ms"]),
        inputTokens: firstNum(attrs, ["gen_ai.usage.input_tokens", "diy2.llm.input_tokens"]),
        outputTokens: firstNum(attrs, ["gen_ai.usage.output_tokens", "diy2.llm.output_tokens"]),
        cost: firstNum(attrs, ["gen_ai.usage.cost"]),
        tool: firstStr(attrs, ["diy2.tool.name", "gen_ai.tool.name"]),
        brief: firstStr(attrs, ["diy2.tool.brief"]),
        finishReason: firstStr(attrs, ["diy2.llm.finish_reason"]),
        turnId: firstStr(attrs, ["diy2.turn.id"]),
        chatId: firstStr(attrs, ["gen_ai.conversation.id"]),
        requestBytes: firstNum(attrs, ["diy2.request.bytes"]),
        rpcMethod: firstStr(attrs, ["diy2.rpc.method"]),
        traceId,
        spanId,
        parentSpanId: strOrNull(span["parent_id"]),
    };
}

function dateStamp(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * 事件流数据源：按实例 home 读本地 trace jsonl，增量解析。
 *
 * 实例状态在内存里（dev 进程活多久就留多久）：file path → 读到的偏移；行按
 * `${instance}|${traceId}|${spanId}` 存 Map（重读 / 轮转都不会重复）。
 */
export class EventsManager {
    private readonly cursors = new Map<string, Cursor>();
    private readonly rows = new Map<string, ActivityRow>();

    /** 读一轮（每个实例的 trace 目录），返回窗口内的行（按 ts 升序） */
    async snapshot(targets: readonly EventsTarget[], input: EventsQueryInput = {}): Promise<EventsSnapshot> {
        const now = Date.now();
        const windowMin = clampInt(input.windowMin, 1, MAX_WINDOW_MIN, DEFAULT_WINDOW_MIN);
        const limit = clampInt(input.limit, 1, MAX_LIMIT, DEFAULT_LIMIT);
        const since = now - windowMin * 60_000;

        const sources: EventsSource[] = [];
        // 同一个 home 只读一次（多 target 指向同一数据根时不重复读）
        const seenHomes = new Set<string>();
        for (const target of targets) {
            const home = target.home ?? null;
            if (home === null || home === "" || seenHomes.has(home)) continue;
            seenHomes.add(home);
            const meta: InstanceMeta = {
                instance:
                    target.name !== undefined && target.name !== null && target.name !== ""
                        ? target.name
                        : `${target.app ?? "?"}.${target.launch ?? "?"}`,
                app: target.app ?? null,
                launch: target.launch ?? null,
                worktree: target.worktree ?? null,
                port: target.port ?? null,
            };
            try {
                const files = await this.readHome(home, meta, now);
                sources.push({
                    instance: meta.instance,
                    home,
                    files,
                    rows: 0,
                });
            } catch (error: unknown) {
                sources.push({
                    instance: meta.instance,
                    home,
                    files: 0,
                    rows: 0,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        this.prune(now);
        const picked: ActivityRow[] = [];
        for (const row of this.rows.values()) {
            if (row.ts >= since) picked.push(row);
        }
        picked.sort((a, b) => a.ts - b.ts);
        const truncated = picked.length > limit;
        const rows = truncated ? picked.slice(picked.length - limit) : picked;

        for (const source of sources) {
            let count = 0;
            for (const row of rows) {
                if (row.instance === source.instance) count += 1;
            }
            (source as { rows: number }).rows = count;
        }
        return { at: now, since, rows, sources, truncated };
    }

    /** 读一个实例 home 的 trace 目录；返回这次看到几个 trace 文件 */
    private async readHome(home: string, meta: InstanceMeta, now: number): Promise<number> {
        const dir = join(home, "log", "trace");
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            return 0;
        }
        // 只看昨天 / 今天的文件（窗口最多 24h；更早的不会进窗口）
        const today = dateStamp(now);
        const yesterday = dateStamp(now - 24 * 60 * 60_000);
        const files: string[] = [];
        for (const name of names) {
            const match = TRACE_FILE_RE.exec(name);
            if (match === null) continue;
            const day = match[1]!;
            if (day < yesterday || day > today) continue;
            files.push(name);
        }
        files.sort();
        let count = 0;
        for (const name of files) {
            const path = join(dir, name);
            try {
                await this.readFile(path, meta);
                count += 1;
            } catch {
                // 单个文件读坏了不影响其它实例 / 文件
            }
        }
        return count;
    }

    /** 增量读一个 trace 文件的新字节 */
    private async readFile(path: string, meta: InstanceMeta): Promise<void> {
        const stat = statSync(path);
        const size = stat.size;
        const ino = stat.ino;
        let cursor = this.cursors.get(path);
        if (cursor === undefined) {
            cursor = { offset: 0, rest: Buffer.alloc(0), ino };
            this.cursors.set(path, cursor);
        }
        // 轮转：同名文件换成另一个 inode（旧内容挪去 .1、新文件从头写）→ 从头重读；
        // 大小变小也算（inode 可能被文件系统复用）
        if (cursor.ino !== ino || size < cursor.offset) {
            cursor.offset = 0;
            cursor.rest = Buffer.alloc(0);
            cursor.ino = ino;
        }
        if (size === cursor.offset) return;
        const length = size - cursor.offset;
        let chunk = Buffer.alloc(length);
        const handle = await open(path, "r");
        try {
            let read = 0;
            while (read < length) {
                const result = await handle.read(chunk, read, length - read, cursor.offset + read);
                if (result.bytesRead <= 0) break;
                read += result.bytesRead;
            }
            if (read < length) chunk = chunk.subarray(0, read);
        } finally {
            await handle.close();
        }
        const buffer = cursor.rest.length === 0 ? chunk : Buffer.concat([cursor.rest, chunk]);
        let start = 0;
        let newline = buffer.indexOf(0x0a, start);
        while (newline !== -1) {
            const line = buffer.subarray(start, newline).toString("utf8").trim();
            start = newline + 1;
            newline = buffer.indexOf(0x0a, start);
            if (line === "") continue;
            let raw: unknown;
            try {
                raw = JSON.parse(line) as unknown;
            } catch {
                continue; // 半行 / 坏行：跳过
            }
            const row = activityRowOf(raw, meta);
            if (row === null) continue;
            this.rows.set(`${row.instance}\u0000${row.traceId}\u0000${row.spanId}`, row);
        }
        cursor.rest = Buffer.from(buffer.subarray(start));
        cursor.offset = size;
    }

    /** 内存有界：丢掉太旧的行，超上限时丢最旧的 */
    private prune(now: number): void {
        const cutoff = now - (MAX_WINDOW_MIN + 60) * 60_000;
        for (const [key, row] of this.rows) {
            if (row.ts < cutoff) this.rows.delete(key);
        }
        if (this.rows.size <= MAX_KEPT_ROWS) return;
        const ordered = [...this.rows.entries()].sort((a, b) => a[1].ts - b[1].ts);
        const overflow = ordered.length - MAX_KEPT_ROWS;
        for (let index = 0; index < overflow; index += 1) {
            const entry = ordered[index];
            if (entry !== undefined) this.rows.delete(entry[0]);
        }
    }
}
