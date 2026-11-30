// proxy.ts —— 把模型网关换成可控的一跳：转发 / 注入 / 录制 + **运行时指挥**。
//
// 为什么是代理而不是改产品：产品（diy2）只认 `model.yaml` 里的 baseURL。把 lab 数据根的
// baseURL 指到本代理，就能在不改一行业务代码的前提下造故障、录响应帧、脱离网络重放。
//
// 两层能力：
//   · 启动时给的剧本（`options.chaos`）；
//   · **运行时指挥**（`/__chaos/apply` / `/__chaos/off` / `/__chaos/state`）：dev 的 UI
//     或 CLI 随时换剧本，不用重启代理 —— 这是「在测试点上做调整」的前提。
//
// 这一跳上没有 TLS（本地明文 HTTP），上游仍是 https —— 只终结客户端这一侧。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { classify, writeCase, type CaseKind, type CaseResponse, type ChaosCase } from './case';
import { describeFaults, faultForRequest, parseFaults, type ChaosOptions } from './spec';
import { findCase, TEST_CASES } from './cases';
import { uiHtml } from './ui';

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
     * 而请求到代理这里 host 已变成 `127.0.0.1` —— 那一层不认识它，就得由代理补。
     */
    readonly headers?: Readonly<Record<string, string>>;
    /** 单条 case 的响应帧上限（字节，缺省 4MB） */
    readonly maxCaseBytes?: number;
    readonly now?: () => number;
    readonly log?: (line: string) => void;
}

/** 一次触发（`/__chaos/state` 回给 UI 看「刚才到底有没有生效」） */
export interface ChaosTrigger {
    readonly at: number;
    readonly path: string;
    readonly model?: string;
    readonly fault: string;
}

export interface RunningProxy {
    readonly url: string;
    readonly close: () => Promise<void>;
    readonly stats: () => { requests: number; cases: number };
    /** 运行时换剧本（等价于 `POST /__chaos/apply`）；返回人话描述 */
    readonly apply: (chaos: ChaosOptions) => string;
    /** 停掉注入（继续转发） */
    readonly off: () => void;
    /** 当前状态（UI 轮询这个） */
    readonly state: () => { chaos: ChaosOptions; description: string; requests: number; cases: number; triggers: ChaosTrigger[] };
}

const DEFAULT_MAX_CASE_BYTES = 4 * 1024 * 1024;
const MAX_TRIGGERS = 20;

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

/** `/__chaos/*` 的响应（本地控制面，永远 JSON） */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body, null, 2);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
}

export function startChaosProxy(options: ProxyOptions): Promise<RunningProxy> {
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? ((line: string) => console.log(line));
    const maxCaseBytes = options.maxCaseBytes ?? DEFAULT_MAX_CASE_BYTES;
    const record = options.record ?? 'failures';
    let chaos: ChaosOptions = options.chaos ?? {};
    /** 本次 apply 之后**已经注入过**几个请求（预算 maxHits 用它；apply/off 都清零） */
    let hits = 0;
    /**
     * 本次 apply 之后**收到过**几个请求。
     *
     * 为什么不用全局序号：`failFirst` / `everyNth` 说的是「这次场景下的第几个请求」。
     * 以前喂给它们的是代理的**全局**请求计数 —— 代理跑过几次之后 `failFirst: 1` 永远
     * 落不到新的请求上，现象就是「点了用例，lab 里毫无反应」（2026-11-30 用户实测踩到）。
     */
    let sinceApply = 0;
    let requests = 0;
    let cases = 0;
    const triggers: ChaosTrigger[] = [];

    const describe = (): string => describeFaults(chaos.faults ?? [], chaos.failFirst);

    const server: Server = createServer((req, res) => {
        // 控制面不进计数：它是 UI/CLI 在指挥，不是模型流量
        if ((req.url ?? '').startsWith('/__chaos/')) {
            void handleControl(req, res);
            return;
        }
        requests += 1;
        void handle(req, res, requests - 1, now());
    });

    async function handleControl(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const path = (req.url ?? '').replace(/\?.*$/, '');
        try {
            // 指挥面板（就是本文件上面那套控制端点的人形包装；不引前端框架，打开即用）
            if (path === '/__chaos/ui' || path === '/__chaos' || path === '/') {
                const html = uiHtml();
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
                res.end(html);
                return;
            }
            if (path === '/__chaos/state') {
                sendJson(res, 200, {
                    description: describe(),
                    chaos: {
                        faults: (chaos.faults ?? []).map((fault) => fault.kind),
                        failFirst: chaos.failFirst ?? null,
                        everyNth: chaos.everyNth ?? null,
                        maxHits: chaos.maxHits ?? null,
                        hits,
                    },
                    requests,
                    cases,
                    triggers,
                });
                return;
            }
            if (path === '/__chaos/cases') {
                sendJson(res, 200, { cases: TEST_CASES });
                return;
            }
            if (path === '/__chaos/off') {
                chaos = {};
                hits = 0;
                sinceApply = 0;
                log('[chaos] 收到 off —— 注入已停，继续纯转发');
                sendJson(res, 200, { ok: true, description: describe() });
                return;
            }
            if (path === '/__chaos/apply' && (req.method ?? 'GET') === 'POST') {
                const raw = (await readBody(req)).toString('utf8');
                const input = JSON.parse(raw === '' ? '{}' : raw) as {
                    faults?: string | readonly string[];
                    failFirst?: number;
                    everyNth?: number;
                    maxHits?: number;
                    caseId?: string;
                };
                // 直接给用例 id：剧本与预算以 `cases.ts` 为准（面板不重复一份规则）
                const fromCase = input.caseId === undefined ? undefined : findCase(input.caseId);
                if (input.caseId !== undefined && fromCase === undefined) {
                    sendJson(res, 400, { ok: false, error: `没有这条用例：${input.caseId}` });
                    return;
                }
                // 归一成同一种形状：用例那边是 `injection`，手填那边是 `faults`/`failFirst`/`everyNth`
                const effective: { faults: string; failFirst?: number; everyNth?: number; maxHits?: number } =
                    fromCase === undefined
                        ? {
                              faults:
                                  typeof input.faults === 'string'
                                      ? input.faults
                                      : (input.faults ?? []).join(','),
                              ...(typeof input.failFirst === 'number' ? { failFirst: input.failFirst } : {}),
                              ...(typeof input.everyNth === 'number' ? { everyNth: input.everyNth } : {}),
                              ...(typeof input.maxHits === 'number' ? { maxHits: input.maxHits } : {}),
                          }
                        : fromCase.injection;
                const list = effective.faults;
                const faults = parseFaults(list);
                if (list.trim() !== '' && faults.length === 0) {
                    sendJson(res, 400, { ok: false, error: `认不出来的剧本：${list}` });
                    return;
                }
                chaos = {
                    faults,
                    ...(typeof effective.failFirst === 'number' && effective.failFirst > 0
                        ? { failFirst: effective.failFirst }
                        : {}),
                    ...(typeof effective.everyNth === 'number' && effective.everyNth > 1
                        ? { everyNth: effective.everyNth }
                        : {}),
                    ...(typeof effective.maxHits === 'number' && effective.maxHits > 0
                        ? { maxHits: effective.maxHits }
                        : {}),
                };
                hits = 0;
                sinceApply = 0;
                log(`[chaos] 收到 apply${fromCase === undefined ? '' : `（用例 ${fromCase.id}）`} —— 现在生效：${describe()}`);
                sendJson(res, 200, { ok: true, description: describe() });
                return;
            }
            sendJson(res, 404, { ok: false, error: `没有这个控制端点：${path}` });
        } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error) });
        }
    }

    function recordCase(input: {
        req: IncomingMessage;
        index: number;
        started: number;
        faultLabel: string;
        fault?: ChaosCase['source']['fault'];
        kind: CaseKind;
        response: CaseResponse;
        request: { bytes: number; model?: string; messages?: number; stream?: boolean };
    }): void {
        if (options.casesDir === undefined || record === 'off') return;
        const failed = input.kind !== 'ok';
        if (record === 'failures' && !failed && input.fault === undefined) return;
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
        // 预算用完 ⇒ 自动停注入（「忘了关」是最常见的人为事故，别指望人回来点停）
        if (chaos.maxHits !== undefined && hits >= chaos.maxHits) {
            chaos = {};
            hits = 0;
            log('[chaos] 预算用完 —— 注入已自动停止（继续纯转发）');
        }
        const fault = faultForRequest(chaos, sinceApply);
        sinceApply += 1;
        if (fault !== undefined) hits += 1;
        const faultLabel = fault?.kind ?? 'pass';

        // ① EPIPE：读完请求头就掐。客户端此刻可能还在写请求体 ⇒ 它拿到的是「请求没送达」。
        if (fault?.kind === 'epipe') {
            recordCase({
                req,
                index,
                started,
                faultLabel,
                fault: 'epipe',
                kind: 'transport',
                response: { mode: 'error', error: { code: 'EPIPE', message: 'write EPIPE（chaos 注入）' } },
                request: { bytes: 0 },
            });
            triggers.unshift({ at: started, path: req.url ?? '/', fault: 'epipe' });
            if (triggers.length > MAX_TRIGGERS) triggers.pop();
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

        // ② HTTP 错误：直接回状态码 + JSON 错误体（测 429 / 401 / 500 的处理与话术）
        if (fault?.kind === 'status') {
            const payload = JSON.stringify({ error: { message: `chaos: 注入 HTTP ${String(fault.status)}`, type: 'chaos_injected' } });
            res.writeHead(fault.status, { 'content-type': 'application/json; charset=utf-8' });
            res.end(payload);
            recordCase({
                req,
                index,
                started,
                faultLabel,
                fault: 'status',
                kind: classify({ status: fault.status }),
                response: { mode: 'sse', status: fault.status, headersAfterMs: 0, frames: [{ at: 0, raw: payload }] },
                request: { bytes: body.length, ...summary },
            });
            triggers.unshift({ at: started, path: req.url ?? '/', ...(summary.model === undefined ? {} : { model: summary.model }), fault: `status:${String(fault.status)}` });
            if (triggers.length > MAX_TRIGGERS) triggers.pop();
            log(`[chaos] #${String(index)} status → HTTP ${String(fault.status)}`);
            return;
        }

        // ③ 空响应：200 + 一个字节都没有（测「上游说成功但没内容」）
        if (fault?.kind === 'empty') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            res.end();
            recordCase({
                req,
                index,
                started,
                faultLabel,
                fault: 'empty',
                kind: 'empty',
                response: { mode: 'sse', status: 200, headersAfterMs: 0, frames: [] },
                request: { bytes: body.length, ...summary },
            });
            triggers.unshift({ at: started, path: req.url ?? '/', ...(summary.model === undefined ? {} : { model: summary.model }), fault: 'empty' });
            if (triggers.length > MAX_TRIGGERS) triggers.pop();
            log(`[chaos] #${String(index)} empty → 200 空响应体`);
            return;
        }

        // ④ 首包长尾：先静默，再去上游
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
                ...(fault === undefined ? {} : { fault: fault.kind }),
                kind: classify({ errorCode: code ?? 'ECONNRESET' }),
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
        let pending = '';
        let frameCount = 0;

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
                ...(fault === undefined ? {} : { fault: fault.kind }),
                kind: classify({
                    status: upstream.status,
                    ...(resetAfterFrames === undefined ? {} : { resetAfterChunks: resetAfterFrames }),
                    ...(frames.length === 0 ? { empty: true } : {}),
                }),
                response,
                request: { bytes: body.length, ...summary },
            });
            if (fault !== undefined) {
                triggers.unshift({
                    at: started,
                    path: req.url ?? '/',
                    ...(summary.model === undefined ? {} : { model: summary.model }),
                    fault: faultLabel,
                });
                if (triggers.length > MAX_TRIGGERS) triggers.pop();
            }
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
                        resetAfterFrames = frameCount - 1;
                        await delay(20);
                        hardReset(res.socket);
                        log(`[chaos] #${String(index)} mid-stream-reset —— 吐 ${String(frameCount - 1)} 帧后掐断`);
                        finalize();
                        return;
                    }
                    if (fault?.kind === 'slow-chunks') await delay(fault.betweenMs);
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
            log(`[chaos] 监听 ${url} → 上游 ${options.upstream}｜${describe()}`);
            log(`[chaos] 指挥接口：POST ${url}/__chaos/apply ｜ /__chaos/off ｜ GET /__chaos/state`);
            resolve({
                url,
                close: () =>
                    new Promise<void>((done, fail) => {
                        server.close((error) => (error === undefined ? done() : fail(error)));
                    }),
                stats: () => ({ requests, cases }),
                apply: (next) => {
                    chaos = next;
                    log(`[chaos] 剧本已更新：${describe()}`);
                    return describe();
                },
                off: () => {
                    chaos = {};
                },
                state: () => ({ chaos, description: describe(), requests, cases, triggers }),
            });
        });
    });
}
