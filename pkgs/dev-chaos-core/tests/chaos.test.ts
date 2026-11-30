// chaos.test.ts —— 代理这套东西自己要先可靠：造得出、录得下、放得回。
//
// 为什么钉三条：
//   ① 注入（EPIPE / 首包延迟 / 流中断）如果悄悄失效，你会以为在复现故障，其实一切正常；
//   ② 录制如果少了响应帧，回放就只能放个空壳；
//   ③ 回放如果时序不对，「静默 60s」这段就演不出来 —— 而那正是要观察的东西。

import { mkdtempSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { listCases, readCase } from '../src/case';
import { startChaosProxy, type RunningProxy } from '../src/proxy';
import { startReplay, type RunningReplay } from '../src/replay';
import { describeFaults, faultForRequest, parseFault, parseFaults } from '../src/spec';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const done of cleanups.splice(0)) await done();
});

/** 假上游：吐 3 块 SSE，然后收尾 */
async function fakeUpstream(): Promise<{ url: string; server: Server }> {
    const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: one\n\n');
            res.write('data: two\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address() as AddressInfo;
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    return { url: `http://127.0.0.1:${String(address.port)}`, server };
}

async function proxy(overrides: Partial<Parameters<typeof startChaosProxy>[0]> = {}): Promise<RunningProxy> {
    const upstream = await fakeUpstream();
    const started = await startChaosProxy({
        port: 0,
        upstream: upstream.url,
        record: 'off',
        log: () => undefined,
        ...overrides,
    });
    cleanups.push(() => started.close());
    return started;
}

const BODY = JSON.stringify({ model: 'm-1', stream: true, messages: [{ role: 'user', content: 'hi' }] });

describe('剧本解析', () => {
    it('三种都认，逗号能并列，认不出来返回空', () => {
        expect(parseFault('epipe')).toEqual({ kind: 'epipe' });
        expect(parseFault('headers-delay=120s')).toEqual({ kind: 'headers-delay', ms: 120_000 });
        expect(parseFault('mid-stream-reset@5')).toEqual({ kind: 'mid-stream-reset', afterChunks: 5 });
        expect(parseFaults('epipe,mid-stream-reset@2')).toHaveLength(2);
        expect(parseFaults('胡说')).toEqual([]);
        expect(describeFaults([], undefined)).toContain('不注入');
    });

    it('failFirst：前 N 个请求注入，之后放行', () => {
        const options = { faults: [{ kind: 'epipe' as const }], failFirst: 2 };
        expect(faultForRequest(options, 0)).toEqual({ kind: 'epipe' });
        expect(faultForRequest(options, 1)).toEqual({ kind: 'epipe' });
        expect(faultForRequest(options, 2)).toBeUndefined();
    });
});

describe('注入', () => {
    it('epipe：客户端拿到的就是「请求没送达」（和产品日志里那 6 条同一类）', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'epipe' }] } });
        const result = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY }).then(
            () => 'settled',
            (error: unknown) => String((error as { cause?: { code?: string } }).cause?.code ?? error),
        );
        expect(result).toMatch(/EPIPE|ECONNRESET|socket hang up/i);
    });

    it('headers-delay：首包被真的拖后（客户端量到的时间不小于注入值）', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'headers-delay', ms: 300 }] } });
        const started = Date.now();
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        expect(res.status).toBe(200);
        await res.text();
        expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    });

    it('mid-stream-reset：前 N 块放行，之后流断', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'mid-stream-reset', afterChunks: 1 }] } });
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        const first = decoder.decode((await reader.read()).value);
        expect(first).toContain('data: one');
        await expect(reader.read()).rejects.toThrow();
    });

    it('failFirst=1：第一个请求坏、第二个正常（这才验得出「重试救回来了」）', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'epipe' }], failFirst: 1 } });
        const first = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY }).then(
            () => 'settled',
            () => 'failed',
        );
        expect(first).toBe('failed');
        const second = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        expect(second.status).toBe(200);
        expect(await second.text()).toContain('data: two');
    });
});

describe('录制 → 回放', () => {
    it('录下的 case 有请求摘要与响应帧，分类进对得上名字的目录', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'chaos-cases-'));
        const run = await proxy({ record: 'failures', casesDir: dir, chaos: { faults: [{ kind: 'mid-stream-reset', afterChunks: 1 }] } });
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        await res.text().catch(() => undefined);
        // 等一拍，让录制落盘
        await new Promise((done) => setTimeout(done, 50));

        const items = listCases(dir);
        expect(items.length).toBeGreaterThan(0);
        expect(readdirSync(dir)).toContain('stall-stream');
        const item = readCase(items[0]!.path);
        expect(item.request.model).toBe('m-1');
        expect(item.request.messages).toBe(1);
        expect(item.response.mode).toBe('sse');
        if (item.response.mode === 'sse') {
            expect(item.response.frames.length).toBeGreaterThan(0);
            expect(item.response.resetAfterChunks).toBe(1);
        }
    });

    it('回放：时序照原样（首包延迟 + 帧），脱离网络也能演', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'chaos-replay-'));
        const run = await proxy({ record: 'all', casesDir: dir });
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        await res.text();
        await new Promise((done) => setTimeout(done, 50));

        const items = listCases(dir);
        expect(items.length).toBeGreaterThan(0);
        const item = readCase(items[0]!.path);

        const replay: RunningReplay = await startReplay({ port: 0, cases: [item], log: () => undefined });
        cleanups.push(() => replay.close());
        const started = Date.now();
        const played = await fetch(`${replay.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        expect(played.status).toBe(200);
        const text = await played.text();
        expect(text).toContain('data: [DONE]');
        // 原 case 的 headersAfterMs 很小，这里只要求「放得完、放得对」
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(replay.served()).toBe(1);
    });
});

describe('新剧本：HTTP 错误 / 空响应 / 块间慢', () => {
    it('status=429：不退到上游，直接回 429 + JSON 错误体', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'status', status: 429 }] } });
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        expect(res.status).toBe(429);
        expect(await res.text()).toContain('chaos_injected');
    });

    it('empty：200 但一个字节都没有（测「上游说成功却没内容」）', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'empty' }] } });
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('');
    });

    it('slow-chunks：块之间真的慢（3 帧 × 80ms 至少 160ms）', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'slow-chunks', betweenMs: 80 }] } });
        const started = Date.now();
        const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
        expect(await res.text()).toContain('data: [DONE]');
        expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    });

    it('everyNth=2：每隔一个坏一次（偶发，不是必坏）', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'status', status: 500 }], everyNth: 2 } });
        const codes: number[] = [];
        for (let i = 0; i < 4; i += 1) {
            const res = await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY });
            codes.push(res.status);
            await res.text();
        }
        expect(codes).toEqual([500, 200, 500, 200]);
    });
});

describe('控制面（dev UI / CLI 走这条）', () => {
    it('apply 换剧本 → 立刻生效；off → 回到纯转发；state 报得出触发记录', async () => {
        const run = await proxy({ record: 'off' });
        // 初始：不注入
        expect((await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY })).status).toBe(200);

        const applied = await fetch(`${run.url}/__chaos/apply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ faults: 'status=503' }),
        });
        expect(applied.status).toBe(200);
        expect((await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY })).status).toBe(503);

        const state = (await (await fetch(`${run.url}/__chaos/state`)).json()) as {
            chaos: { faults: string[] };
            triggers: { fault: string }[];
            requests: number;
        };
        expect(state.chaos.faults).toEqual(['status']);
        expect(state.triggers[0]?.fault).toBe('status:503');
        // 控制面请求不混进模型流量计数
        expect(state.requests).toBe(2);

        await fetch(`${run.url}/__chaos/off`, { method: 'POST' });
        expect((await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY })).status).toBe(200);
    });

    it('apply 认不出来的剧本 ⇒ 400，且不改变当前剧本', async () => {
        const run = await proxy({ chaos: { faults: [{ kind: 'status', status: 500 }] } });
        const bad = await fetch(`${run.url}/__chaos/apply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ faults: '胡说' }),
        });
        expect(bad.status).toBe(400);
        expect((await fetch(`${run.url}/v1/chat/completions`, { method: 'POST', body: BODY })).status).toBe(500);
    });
});
