// prune.test.ts —— 清理 case 目录：每个分类只留最新 N 条。

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listCases, pruneCases, writeCase, type ChaosCase } from '../src';

function makeCase(kind: ChaosCase['kind'], name: string, at: string): ChaosCase {
    return {
        name,
        kind,
        at,
        request: { method: 'POST', path: '/v1/messages', bytes: 128, stream: true },
        response: {
            mode: 'sse',
            status: 200,
            headersAfterMs: 10,
            frames: [{ at: 12, raw: 'data: hi\n\n' }],
        },
        source: { via: 'chaos', fault: 'headers-delay' },
    };
}

describe('pruneCases', () => {
    it('每个分类按 at 降序保留最新 N 条，其余删掉并返回被删路径', () => {
        const root = mkdtempSync(join(tmpdir(), 'chaos-prune-'));
        writeCase(root, makeCase('stall-first', 'a-old', '2026-01-01T00:00:00.000Z'));
        writeCase(root, makeCase('stall-first', 'a-mid', '2026-02-01T00:00:00.000Z'));
        writeCase(root, makeCase('stall-first', 'a-new', '2026-03-01T00:00:00.000Z'));
        writeCase(root, makeCase('transport', 'b-old', '2026-01-15T00:00:00.000Z'));
        writeCase(root, makeCase('transport', 'b-new', '2026-04-15T00:00:00.000Z'));

        const deleted = pruneCases(root, { keepPerKind: 2 });

        expect(deleted.map((path) => path.split('/').pop())).toEqual(['a-old.json']);
        expect(listCases(root).map((entry) => `${entry.kind}/${entry.name}`)).toEqual([
            'stall-first/a-mid',
            'stall-first/a-new',
            'transport/b-new',
            'transport/b-old',
        ]);
    });

    it('keepPerKind=0 时该分类全删', () => {
        const root = mkdtempSync(join(tmpdir(), 'chaos-prune-zero-'));
        writeCase(root, makeCase('transport', 'a', '2026-01-01T00:00:00.000Z'));
        writeCase(root, makeCase('transport', 'b', '2026-02-01T00:00:00.000Z'));
        writeCase(root, makeCase('stall-first', 'c', '2026-03-01T00:00:00.000Z'));

        const deleted = pruneCases(root, { keepPerKind: 0 });

        // 返回值按完整路径升序：stall-first/ < transport/
        expect(deleted.map((path) => path.split('/').pop())).toEqual(['c.json', 'a.json', 'b.json']);
        expect(listCases(root)).toEqual([]);
    });

    it('root 不存在时返回空数组而不是抛错', () => {
        expect(pruneCases(join(tmpdir(), 'chaos-prune-no-such-root-xyz'), { keepPerKind: 0 })).toEqual([]);
    });
});
