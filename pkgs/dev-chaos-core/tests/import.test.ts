// import.test.ts —— 产品 case → chaos case 的转换（尤其「有损」这件事要被说出来）。

import { describe, expect, it } from 'vitest';

import { isProductCase, productCaseToChaosCase, type ProductCase } from '../src/import';

/** 一份 429（真实样本的形状：head 是 JSON 错误体，outcome 仍是 ok） */
const GATEWAY_429: ProductCase = {
    at: '2026-11-30T16:08:30.728Z',
    turnId: 'turn-mx3gpyca',
    modelKey: 'chaos@chaos/deepseek-v4.1-flash',
    code: 'gateway/429',
    origin: 'gateway',
    retryable: true,
    httpStatus: 429,
    raw: { type: 'AI_APICallError', message: 'chaos: 注入 HTTP 429' },
    timing: {
        at: '2026-11-30T16:08:30.646Z',
        url: '127.0.0.1:4517/inference/go/openai/v1/chat/completions',
        headersMs: 26,
        firstChunkMs: 31,
        totalMs: 32,
        bytes: 70,
        outcome: 'ok',
        status: 429,
        head: '{"error":{"message":"chaos: 注入 HTTP 429","type":"chaos_injected"}}',
    },
};

/** 请求没送达：有 errno、没有 head */
const EPIPE: ProductCase = {
    turnId: 'turn-x',
    code: 'transport/epipe',
    modelKey: 'm',
    timing: { url: 'gw/v1/chat/completions', headersMs: 0, outcome: 'error', errno: 'EPIPE' },
    raw: { message: 'write EPIPE' },
};

/** 吐过字之后断了：有 head，outcome=error，且线上没留全 */
const STALL_STREAM: ProductCase = {
    turnId: 'turn-y',
    code: 'stall/stream',
    producedChars: 120,
    timing: {
        url: 'gw/v1/chat/completions',
        headersMs: 800,
        firstChunkMs: 900,
        bytes: 40_000,
        outcome: 'error',
        head: 'data: {"choices":[{"delta":{"content":"第一块"}}]}\n\n',
    },
};

describe('productCaseToChaosCase', () => {
    it('429：转成 status，时序照原样，并说明「帧边界已丢」', () => {
        const { item, notes } = productCaseToChaosCase(GATEWAY_429);
        expect(item?.kind).toBe('status');
        expect(item?.response).toMatchObject({ mode: 'sse', status: 429, headersAfterMs: 26 });
        const frames = item?.response.mode === 'sse' ? item.response.frames : [];
        expect(frames).toHaveLength(1);
        expect(frames[0]?.at).toBe(31);
        expect(frames[0]?.raw).toContain('chaos: 注入 HTTP 429');
        expect(notes.join(' ')).toContain('帧边界已丢');
        expect(item?.request.path).toBe('/inference/go/openai/v1/chat/completions');
    });

    it('EPIPE：转成 error 模式（重放时直接掐连接），不需要 head', () => {
        const { item } = productCaseToChaosCase(EPIPE);
        expect(item?.kind).toBe('transport');
        expect(item?.response).toMatchObject({ mode: 'error', error: { code: 'EPIPE' } });
    });

    it('吐过字之后断：整块一帧 + 吐完就掐，并说明线上只留了开头', () => {
        const { item, notes } = productCaseToChaosCase(STALL_STREAM);
        expect(item?.kind).toBe('stall-stream');
        expect(item?.response.mode === 'sse' && item.response.resetAfterChunks).toBe(1);
        const text = notes.join(' ');
        expect(text).toContain('掐断');
        expect(text).toContain('只留了开头');
    });

    it('没有 timing（连请求都没发出去）就老实跳过，不造假的 case', () => {
        const outcome = productCaseToChaosCase({ turnId: 't', code: 'x' });
        expect(outcome.item).toBeUndefined();
        expect(outcome.skipped).toContain('timing');
    });

    it('名字带 turnId，一眼认得出是哪一条', () => {
        expect(productCaseToChaosCase(GATEWAY_429).item?.name).toBe('gateway_429_turn-mx3gpyca');
    });
});

describe('isProductCase', () => {
    it('有 turnId 或 timing 才算', () => {
        expect(isProductCase({ turnId: 't' })).toBe(true);
        expect(isProductCase({ timing: {} })).toBe(true);
        expect(isProductCase({ hello: 1 })).toBe(false);
        expect(isProductCase(null)).toBe(false);
    });
});
