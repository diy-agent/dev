// replay.ts —— 把一条 case 当成真的网关重放出来（脱离网络）。
//
// 为什么要重放而不是「再打一次真网关」：
//   · 出事的那一刻（首包 96.5s、第 5 块断流）**不会随叫随到**，真网关今天再没复现过；
//   · 回放能把「同一段时序」按原样再演一遍，于是 UI 的反应可以反复看、可以截图、
//     可以写断言（dev 仓的 vitest + 浏览器）。
//
// 时序口径：`afterMs` 是相对**请求发出**的毫秒数（录制时就是这么记的），
// 所以重放出来的「首包延迟」与当时一致 —— 这正是我们想观察的那一段静默。

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ChaosCase } from './case';

export interface ReplayOptions {
    readonly port: number;
    readonly host?: string;
    /** 一或多条 case（多条时按顺序循环：每来一个请求换下一条，方便一轮里演「先坏后好」） */
    readonly cases: readonly ChaosCase[];
    readonly log?: (line: string) => void;
    readonly now?: () => number;
}

export interface RunningReplay {
    readonly url: string;
    readonly close: () => Promise<void>;
    readonly served: () => number;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        (timer as { unref?: () => void }).unref?.();
    });
}

export function startReplay(options: ReplayOptions): Promise<RunningReplay> {
    const log = options.log ?? ((line: string) => console.log(line));
    const now = options.now ?? (() => Date.now());
    if (options.cases.length === 0) throw new Error('replay：没有 case 可放');
    let served = 0;

    const server = createServer((req, res) => {
        const item = options.cases[served % options.cases.length]!;
        served += 1;
        const started = now();
        // 请求体要读完再回（否则客户端写到一半会看到 RST，那就不是重放而是注入 EPIPE 了）
        req.resume();
        req.on('end', () => {
            void respond(item, res, started);
        });
    });

    async function respond(item: ChaosCase, res: import('node:http').ServerResponse, started: number): Promise<void> {
        log(`[replay] ${item.kind}/${item.name} → ${item.response.mode}`);
        if (item.response.mode === 'error') {
            if (item.response.error.code === 'EPIPE' || /ECONNRESET/i.test(item.response.error.code ?? '')) {
                // 请求没送达：照当时那样直接掐 —— 客户端会得到同一个错误
                const socket = res.socket as { resetAndDestroy?: () => void } | null;
                if (typeof socket?.resetAndDestroy === 'function') socket.resetAndDestroy();
                else res.socket?.destroy();
                return;
            }
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: item.response.error.message, code: item.response.error.code } }));
            return;
        }
        const { status, headersAfterMs, frames, resetAfterChunks } = item.response;
        // 首包延迟照原样演：这正是「静默」那一段
        if (headersAfterMs > 0) await delay(headersAfterMs);
        res.writeHead(status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.flushHeaders();
        let elapsed = headersAfterMs;
        let index = 0;
        for (const frame of frames) {
            index += 1;
            const wait = frame.at - elapsed;
            if (wait > 0) await delay(wait);
            elapsed = frame.at;
            if (resetAfterChunks !== undefined && index > resetAfterChunks) {
                const socket = res.socket as { resetAndDestroy?: () => void } | null;
                if (typeof socket?.resetAndDestroy === 'function') socket.resetAndDestroy();
                else res.socket?.destroy();
                log(`[replay] ${item.name} 在第 ${String(index - 1)} 帧后掐断`);
                return;
            }
            res.write(frame.raw);
        }
        if (!res.writableEnded) res.end();
        log(`[replay] ${item.name} 放完 ${String(frames.length)} 帧（头 ${String(headersAfterMs)}ms，共 ${String(now() - started)}ms）`);
    }

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.host ?? '127.0.0.1', () => {
            const address = server.address() as AddressInfo;
            const url = `http://${options.host ?? '127.0.0.1'}:${String(address.port)}`;
            log(`[replay] 监听 ${url}｜${String(options.cases.length)} 条 case（循环）`);
            resolve({
                url,
                close: () =>
                    new Promise<void>((done, fail) => {
                        server.close((error) => (error === undefined ? done() : fail(error)));
                    }),
                served: () => served,
            });
        });
    });
}
