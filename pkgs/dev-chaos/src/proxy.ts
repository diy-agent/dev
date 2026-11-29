// proxy.ts —— 把模型网关换成可控的一跳：转发 / 注入 / 录制。
//
// 为什么是代理而不是改产品：产品（diy2）那边只认 `model.yaml` 里的 baseURL。
// 把 lab 数据根的 baseURL 指到本代理，就能在不改一行业务代码的前提下：
//   · 造故障（EPIPE / 首包长尾 / 流中断）；
//   · 录下**响应帧原文 + 时序**（产品日志里没有这一半，见 `case.ts` 的注释）；
//   · 之后脱离网络重放同一条（`replay.ts`）。
//
// 这一跳上**没有 TLS**（本地明文 HTTP），上游仍是 https —— 我们只终结客户端这一侧，
// 所以不需要证书、不需要改系统代理设置。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { classify, writeCase, type CaseKind, type CaseResponse, type ChaosCase } from './case';
import { describeFaults, faultForRequest, type ChaosOptions } from './spec';

export interface ProxyOptions {
    /** 监听端口；0 = 系统分配（测试用） */
    readonly port: number;
    readonly host?: string;
    /** 上游基址（`https://opencode.ai`）；转发时把原 path 拼在后面 */
    readonly upstream: string;
    readonly chaos?: ChaosOptions;
    /** 录制目录；不传 = 不录 */
    readonly casesDir?: string;
    /** 录什么：`failures`（缺省，只录注入/失败的）/ `all` / `off` */
    readonly record?: 'failures' | 'all' | 'off';
    /**
     * 转发时额外加的头（例如 opencode 网关要的 `x-opencode-session`）。
     *
     * 为什么代理要管这个：provider 的私有约定按 **host** 认领（`opencode.ai`），
     * 而请求到代理这里 host 已经变成 `127.0.0.1` 了 —— 那一层不认识它，就得由代理补。
     */
    readonly headers?: Readonly<Record<string, string>>;
    /** 单条 case 的响应帧上限（字节，缺省 4MB；超了只留前面那部分） */
    readonly maxCaseBytes?: number;
    readonly now?: () => number;
    readonly log?: (line: string) => void;
}

export interface RunningProxy {
    readonly url: string;
    readonly close: () => Promise<void>;
    /** 到目前为止处理了几个请求 / 写了几条 case */
    readonly stats: () => { requests: number; cases: number };
}

const DEFAULT_MAX_CASE_BYTES = 4 * 1024 * 1024;

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        (timer as { unref?: () => void }).unref?.();
    });
}

/** 硬断：RST 而不是 FIN —— 客户端才会拿到「连接断了」，而不是「流正常结束」 */
function hardReset(socket: Socket | null | undefined): void {
    if (socket === null || socket === undefined) return;
    const reset = (socket as { resetAndDestroy?: () => void }).resetAndDestroy;
    if (typeof reset === 'function') reset.call(socket);
    else socket.destroy();
}

function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

/** 从请求体里抖出「模型 / 条数 / 是否流式」三个摘要字段；解析不了就当没有 */
function summarizeRequest(body: Buffer): { model?: string; messages?: number; stream?: boolean } {
    try {
        const parsed = JSON.parse(body.toString('utf8')) as { model?: unknown; messages?: unknown; stream?: unknown };
        return {
            ...(typeof parsed.model === 'string' ? { model: parsed.model } : {}),
            ...(Array.isArray(parsed.messages) ? { messages: parsed.messages.length } : {}),
            ...(typeof parsed.stream === 'boolean' ? { stream: parsed.stream } : {}),
        };
    } catch {
        return {};
    }
}

/**
 * 起代理。
 *
 * 注入时机刻意分两处：
 *   · `epipe` 在**读请求体之前**（客户端还在写 ⇒ 它拿到的是「写不进去」）；
 *   · `headers-delay` 在**转发之前**（这段静默就是首包长尾）；
 *   · `mid-stream-reset` 在**按 SSE 帧计数**之后（不能按 TCP 块数：几个小写会被合成一次读）。
 */
export function startChaosProxy(options: ProxyOptions): Promise<RunningProxy> {
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? ((line: string) => console.log(line));
    const maxCaseBytes = options.maxCaseBytes ?? DEFAULT_MAX_CASE_BYTES;
    const record = options.record ?? 'failures';
    let requests = 0;
    let cases = 0;

    const server: Server = createServer((req, res) => {
        requests += 1;
        void handle(req, res, requests - 1, now());
    });

    function recordCase(input: {
        req: IncomingMessage;
        index: number;
        started: number;
        faultLabel: string;
        injected: boolean;
        kind: CaseKind;
        /** 注入的剧本种类（不是注入就是 undefined） */
        fault?: ChaosCase['source']['fault'];
        response: CaseResponse;
        request: { bytes: number; model?: string; messages?: number; stream?: boolean };
    }): void {
        if (options.casesDir === undefined || record === 'off') return;
        const failed = input.kind !== 'ok';
        if (record === 'failures' && !failed && !input.injected) return;
        const at = new Date(input.started).toISOString();
        const name = `${at.replace(/[:.]/g, '-')}-${String(input.index)}-${input.faultLabel}`;
        const item: ChaosCase = {
            name,
            kind: input.kind,
            at,
            request: {
                method: input.req.method ?? '?',
                path: input.req.url ?? '/',
                bytes: input.request.bytes,
                ...(input.request.model === undefined ? {} : { model: input.request.model }),
                ...(input.request.messages === undefined ? {} : { messages: input.request.messages }),
                ...(input.request.stream === undefined ? {} : { stream: input.request.stream }),
            },
            response: input.response,
            source: input.fault === undefined ? { via: 'live' } : { via: 'chaos', fault: input.fault },
        };
        try {
            const path = writeCase(options.casesDir, item);
            cases += 1;
            log(`[chaos] 录到一条 case：${path}`);
        } catch (error) {
            log(`[chaos] 写 case 失败（不影响请求）：${String(error)}`);
        }
    }

    async function handle(req: IncomingMessage, res: ServerResponse, index: number, started: number): Promise<void> {
        const fault = faultForRequest(options.chaos ?? {}, index);
        const faultLabel = fault?.kind ?? 'pass';

        // ① EPIPE：读完请求头就掐。客户端此刻还在写请求体 ⇒ 它拿到的是「请求没送达」。
        if (fault?.kind === 'epipe') {
            recordCase({
                req,
                index,
                started,
                faultLabel,
                injected: true,
                kind: 'transport',
                fault: 'epipe',
                response: { mode: 'error', error: { code: 'EPIPE', message: 'write EPIPE（chaos 注入）' } },
                request: { bytes: 0 },
            });
            hardReset(req.socket);
            log(`[chaos] #${String(index)} epipe —— 掐掉 ${req.method ?? '?'} ${req.url ?? '?'}`);
            return;
        }

        let body: Buffer;
        try {
            body = await readBody(req);
        } catch {
            res.destroy();
            return;
        }
        const summary = summarizeRequest(body);

        // ② 首包长尾：先静默，再去上游。客户端量到的「request → headers」就是这段时间。
        if (fault?.kind === 'headers-delay') await delay(fault.ms);

        const target = `${options.upstream.replace(/\/$/, '')}${req.url ?? '/'}`;
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
            if (value === undefined) continue;
            if (/^(host|connection|content-length|accept-encoding)$/i.test(key)) continue;
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        headers.set('accept-encoding', 'identity');
        for (const [key, value] of Object.entries(options.headers ?? {})) headers.set(key, value);

        let upstream: Response;
        try {
            upstream = await fetch(target, { method: req.method ?? 'POST', headers, ...(body.length === 0 ? {} : { body: new Uint8Array(body) }) });
        } catch (error) {
            const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
            recordCase({
                req,
                index,
                started,
                faultLabel,
                injected: true,
                kind: classify({ errorCode: code ?? 'ECONNRESET' }),
                ...(fault === undefined ? {} : { fault: fault.kind }),
                response: { mode: 'error', error: { code: code ?? 'unknown', message: String(error) } },
                request: { bytes: body.length, ...summary },
            });
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(`chaos: 上游请求失败：${String(error)}\n`);
            return;
        }

        const headersAfterMs = now() - started;
        res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'text/event-stream',
            'cache-control': 'no-cache',
        });
        res.flushHeaders();

        const frames: { at: number; raw: string }[] = [];
        let bytes = 0;
        let resetAfterFrames: number | undefined;
        const decoder = new TextDecoder();
        const reader = upstream.body?.getReader();
        /** 半帧缓冲：SSE 帧以空行分隔 */
        let pending = '';
        let frameCount = 0;

        /** 收尾：落 case + 打一行。**掐断那条路也要走到**，否则「流中断」永远录不下来 */
        const finalize = (): void => {
            const response: CaseResponse = {
                mode: 'sse',
                status: upstream.status,
                headersAfterMs,
                frames,
                ...(resetAfterFrames === undefined ? {} : { resetAfterChunks: resetAfterFrames }),
            };
            recordCase({
                req,
                index,
                started,
                faultLabel,
                injected: fault !== undefined,
                ...(fault === undefined ? {} : { fault: fault.kind }),
                kind: classify({
                    status: upstream.status,
                    ...(resetAfterFrames === undefined ? {} : { resetAfterChunks: resetAfterFrames }),
                    ...(frames.length === 0 ? { empty: true } : {}),
                }),
                response,
                request: { bytes: body.length, ...summary },
            });
            log(
                `[chaos] #${String(index)} ${faultLabel} → HTTP ${String(upstream.status)} · 头 ${String(headersAfterMs)}ms · ${String(frames.length)} 帧${resetAfterFrames === undefined ? '' : '（中途掐断）'}`,
            );
        };

        if (reader !== undefined) {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value === undefined) continue;
                pending += decoder.decode(value, { stream: true });
                for (;;) {
                    const cut = pending.indexOf('\n\n');
                    if (cut === -1) break;
                    const frame = pending.slice(0, cut + 2);
                    pending = pending.slice(cut + 2);
                    frameCount += 1;
                    if (fault?.kind === 'mid-stream-reset' && frameCount > fault.afterChunks) {
                        // ③ 流中断：先让已写出的帧真的到客户端（否则它只看到「一上来就断」），再 RST
                        resetAfterFrames = frameCount - 1;
                        await delay(20);
                        hardReset(res.socket);
                        log(`[chaos] #${String(index)} mid-stream-reset —— 吐 ${String(frameCount - 1)} 帧后掐断`);
                        finalize();
                        return;
                    }
                    if (bytes < maxCaseBytes) {
                        bytes += Buffer.byteLength(frame, 'utf8');
                        frames.push({ at: now() - started, raw: frame });
                    }
                    res.write(frame);
                }
            }
            if (pending !== '') {
                frames.push({ at: now() - started, raw: pending });
                res.write(pending);
            }
        }
        if (!res.writableEnded) res.end();
        finalize();
    }

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.host ?? '127.0.0.1', () => {
            const address = server.address() as AddressInfo;
            const url = `http://${options.host ?? '127.0.0.1'}:${String(address.port)}`;
            log(
                `[chaos] 监听 ${url} → 上游 ${options.upstream}｜${describeFaults(options.chaos?.faults ?? [], options.chaos?.failFirst)}`,
            );
            resolve({
                url,
                close: () =>
                    new Promise<void>((done, fail) => {
                        server.close((error) => (error === undefined ? done() : fail(error)));
                    }),
                stats: () => ({ requests, cases }),
            });
        });
    });
}
