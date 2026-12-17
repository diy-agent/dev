// case.ts —— 一条「出事轮次」的留档格式（请求摘要 + 响应帧原文 + 时序）。
//
// 为什么只存摘要 + 响应帧：
//   · 请求体是**我们自己拼出来的**（system + 历史 + 工具结果），回放时用真实请求即可，不必抄一份；
//   · 响应帧是模型网关真正吐给我们的字节 —— 这是「首包 96s」「吐 5 块断流」唯一的事实来源，
//     而它现在在产品日志里**完全没有留**（`traffic` 只记请求体与 ttfb）。
//
// 文件按分类落目录：`<cases>/<kind>/<name>.json`，`kind` 与 `run.failed` 的结构化事实同名
// （transport / stall-first / stall-stream / overflow / status / empty / ok），这样
// 「按分类重放」就是按目录挑。

import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { FaultSpec } from './spec';

/** 分类（与产品侧 `run.failed` 的结构化事实对齐；对不上的一律 `other`） */
export type CaseKind =
    | 'transport' // 请求没送达（EPIPE / ECONNRESET）
    | 'stall-first' // 首包前静默过久
    | 'stall-stream' // 吐过字之后静默
    | 'overflow' // 上下文超窗
    | 'status' // 上游回 4xx / 5xx
    | 'empty' // 空响应 / 无法解析
    | 'ok' // 正常（采样时才会留）
    | 'other';

export type CaseResponse =
    | { mode: 'error'; error: { code?: string; message: string } }
    | {
          mode: 'sse';
          status: number;
          /** 响应头相对「请求发出」过了多久（这是首包长尾的关键数字） */
          headersAfterMs: number;
          /** 每一帧的相对时刻（相对请求发出，毫秒）+ 原文；`mode: 'sse'` 下按顺序回放 */
          frames: { at: number; raw: string }[];
          /** 录制时是否在中途被掐断（>0 说明是「流到一半没了」） */
          resetAfterChunks?: number;
      };

export interface ChaosCase {
    readonly name: string;
    readonly kind: CaseKind;
    /** 采集时刻（ISO） */
    readonly at: string;
    /** 请求摘要（不存正文） */
    readonly request: {
        readonly method: string;
        readonly path: string;
        readonly bytes: number;
        readonly model?: string;
        /** 请求体里的消息条数（多步轮次能看出是第几步） */
        readonly messages?: number;
        readonly stream?: boolean;
    };
    readonly response: CaseResponse;
    /** 这一条是怎么造出来的：注入剧本 / 真实流量 */
    readonly source: { readonly via: 'chaos' | 'live'; readonly fault?: FaultSpec['kind'] };
}

/** 分类：先看错误码，再看状态码，最后才认正常 */
export function classify(input: {
    errorCode?: string;
    status?: number;
    resetAfterChunks?: number;
    empty?: boolean;
}): CaseKind {
    if (input.errorCode !== undefined) {
        return /EPIPE|ECONNRESET|UND_ERR|ENOTFOUND|EAI_AGAIN/i.test(input.errorCode) ? 'transport' : 'other';
    }
    if (input.resetAfterChunks !== undefined && input.resetAfterChunks > 0) return 'stall-stream';
    if (input.status !== undefined && input.status >= 400) return 'status';
    if (input.empty === true) return 'empty';
    return 'ok';
}

export function casePath(root: string, item: Pick<ChaosCase, 'kind' | 'name'>): string {
    return join(root, item.kind, `${item.name}.json`);
}

/** 落盘（返回实际路径）；目录不存在就建 —— 「采到一条」不该因为目录缺失而丢 */
export function writeCase(root: string, item: ChaosCase): string {
    const path = casePath(root, item);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(item, null, 2)}\n`, 'utf8');
    return path;
}

export function readCase(path: string): ChaosCase {
    return JSON.parse(readFileSync(path, 'utf8')) as ChaosCase;
}

/** 列目录下所有 case（按分类分组、按名字排序）；目录不存在返回空 */
export function listCases(root: string): { kind: string; name: string; path: string }[] {
    let kinds: string[];
    try {
        kinds = readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch {
        return [];
    }
    const out: { kind: string; name: string; path: string }[] = [];
    for (const kind of kinds) {
        const dir = join(root, kind);
        for (const file of readdirSync(dir)) {
            if (!file.endsWith('.json')) continue;
            out.push({ kind, name: file.slice(0, -5), path: join(dir, file) });
        }
    }
    return out.sort((a, b) => `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`));
}

export interface PruneOptions {
    /** 每个分类保留最新多少条（按 `at` 降序，`0` = 该分类全删） */
    readonly keepPerKind: number;
}

/**
 * 清理 case 目录：每个 kind 按 `at` 降序保留最新 `keepPerKind` 条，其余删除。
 * 返回被删文件的路径（升序）；root 不存在返回 [] —— 没采过就不该报错。
 */
export function pruneCases(root: string, options: PruneOptions): string[] {
    // 直接取，不能写成 `|| 5`：`0` 是合法的「全删」语义，不是「没传」
    const keep = options.keepPerKind;
    const deleted: string[] = [];
    let kinds: string[];
    try {
        kinds = readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch {
        return [];
    }
    for (const kind of kinds) {
        const dir = join(root, kind);
        const entries = readdirSync(dir)
            .filter((file) => file.endsWith('.json'))
            .map((file) => {
                const path = join(dir, file);
                return { path, at: readCase(path).at };
            })
            .sort((a, b) => b.at.localeCompare(a.at));
        for (const entry of entries.slice(keep)) {
            unlinkSync(entry.path);
            deleted.push(entry.path);
        }
    }
    return deleted.sort();
}
