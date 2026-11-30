// import.ts —— 把**产品侧留档的失败**转成能重放的 chaos case。
//
// 两边的差别（这是这一层存在的全部理由）：
//   · 产品（`entity-runtime/case-capture.ts`）只留「失败那一轮」，且**只留响应开头 16KB**——
//     要求它按帧切、存全量，等于让产品替开发工具做录制，产品不该背这个；
//   · chaos 的 case 要的是「帧 + 相对时刻 + 可选的断点」，才能按原时序演一遍。
//
// 所以转换注定是**有损**的，而且必须在输出里老实说明损在哪：
//   · 帧边界已经丢了（产品把字节解码成一段文本）⇒ 重放时整块吐出，然后按 `resetAfterChunks` 掐断；
//   · 只留了开头 ⇒ 后面本来还有多少，只有 `bytes` 这个数字能证明。
//
// 一条原则：**认不出来就不要硬编**。转不了的类型返回 `skipped`，让人看得见，而不是造一个假的 case。

import type { CaseKind, CaseResponse, ChaosCase } from './case';

/** 产品 case 的形状（只声明我们真正读的字段；多出来的不管） */
export interface ProductCase {
    readonly at?: string;
    readonly turnId?: string;
    readonly modelKey?: string;
    readonly code?: string;
    readonly origin?: string;
    readonly retryable?: boolean;
    readonly httpStatus?: number;
    readonly producedChars?: number;
    readonly raw?: { readonly type?: string; readonly message?: string };
    readonly timing?: {
        readonly at?: string;
        readonly url?: string;
        readonly headersMs?: number;
        readonly firstChunkMs?: number | null;
        readonly totalMs?: number;
        readonly bytes?: number;
        readonly outcome?: string;
        readonly status?: number;
        /** 产品把 `timing.code` 落成了这个键（EPIPE / ECONNRESET …） */
        readonly errno?: string;
        readonly head?: string;
    };
}

export interface ImportOutcome {
    readonly item?: ChaosCase;
    readonly notes: readonly string[];
    /** 转不了的原因（有它就说明 item 缺席） */
    readonly skipped?: string;
}

const TRANSPORT = /EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR|ETIMEDOUT/i;

/** 产品 code / errno / 状态码 → chaos 的分类 */
function kindOf(input: {
    errno?: string;
    httpStatus?: number;
    head?: string;
    outcome?: string;
    producedChars?: number;
}): CaseKind {
    if (input.errno !== undefined && TRANSPORT.test(input.errno)) return 'transport';
    if (input.httpStatus !== undefined && input.httpStatus >= 400) return 'status';
    if (input.head !== undefined && input.head !== '' && input.outcome === 'error') return 'stall-stream';
    if ((input.head ?? '') === '' && input.outcome === 'error') return 'stall-first';
    if ((input.head ?? '') === '') return 'empty';
    return 'other';
}

/** `127.0.0.1:4517/inference/go/openai/v1/chat/completions` → `/inference/go/openai/v1/chat/completions` */
function pathOf(url: string | undefined): string {
    if (url === undefined) return '/';
    const slash = url.indexOf('/');
    return slash === -1 ? `/${url}` : url.slice(slash);
}

/** 名字要能一眼认出是哪一条：`<code>_<turn>`（`/` 换成 `_`，文件系统友好） */
function nameOf(product: ProductCase, index: number): string {
    const code = (product.code ?? 'case').replace(/[^\w.-]+/g, '_');
    const turn = (product.turnId ?? `n${String(index)}`).replace(/[^\w.-]+/g, '_');
    return `${code}_${turn}`;
}

/**
 * 一条产品 case → 一条 chaos case（+ 说明它被降级成什么样）。
 *
 * 时序口径保持产品那边记的：`headersAfterMs` = `headersMs`，第一帧的 `at` = `firstChunkMs`
 * （没有就取 `headersMs`）——这样重放出来的「头多久到、首块多久到」与当年一致。
 */
export function productCaseToChaosCase(product: ProductCase, index = 0, name?: string): ImportOutcome {
    const notes: string[] = [];
    const timing = product.timing;
    if (timing === undefined) {
        return { notes, skipped: '没有 timing（连请求都没发出去，或老数据没记四时刻）' };
    }

    const kind = kindOf({
        ...(timing.errno === undefined ? {} : { errno: timing.errno }),
        ...(product.httpStatus === undefined && timing.status === undefined
            ? {}
            : { httpStatus: product.httpStatus ?? timing.status }),
        ...(timing.head === undefined ? {} : { head: timing.head }),
        ...(timing.outcome === undefined ? {} : { outcome: timing.outcome }),
        ...(product.producedChars === undefined ? {} : { producedChars: product.producedChars }),
    });

    const head = timing.head;
    const headersAfterMs = Math.max(0, timing.headersMs ?? 0);

    let response: CaseResponse;
    if (kind === 'transport') {
        response = {
            mode: 'error',
            error: {
                ...(timing.errno === undefined ? {} : { code: timing.errno }),
                message: product.raw?.message ?? product.code ?? '请求没能送达',
            },
        };
        notes.push(`请求没送达（${timing.errno ?? '无 errno'}）：重放时直接掐连接，客户端会拿到同一个错误`);
    } else if (head !== undefined && head !== '') {
        const firstAt = typeof timing.firstChunkMs === 'number' ? timing.firstChunkMs : headersAfterMs;
        // 帧边界已丢：整块当一帧。断不断看线上有没有「吐过东西之后失败」
        const reset = kind === 'stall-stream' ? 1 : undefined;
        response = {
            mode: 'sse',
            status: product.httpStatus ?? timing.status ?? 200,
            headersAfterMs,
            frames: [{ at: Math.max(headersAfterMs, firstAt), raw: head }],
            ...(reset === undefined ? {} : { resetAfterChunks: reset }),
        };
        notes.push(`帧边界已丢（产品把字节解成一段文本）：整块 ${String(Buffer.byteLength(head, 'utf8'))} 字节当一帧吐出`);
        if (reset !== undefined) notes.push('线上是在吐过内容之后失败的 ⇒ 重放吐完这一帧就掐断');
        if (timing.bytes !== undefined && timing.bytes > Buffer.byteLength(head, 'utf8')) {
            notes.push(`线上共 ${String(timing.bytes)} 字节，只留了开头这一截`);
        }
    } else {
        response = {
            mode: 'sse',
            status: product.httpStatus ?? timing.status ?? 502,
            headersAfterMs,
            frames: [],
        };
        notes.push('没有任何响应字节（头都没到）：重放只演「头延迟 + 空流」');
    }

    const item: ChaosCase = {
        name: name ?? nameOf(product, index),
        kind,
        at: product.at ?? timing.at ?? new Date(0).toISOString(),
        request: {
            method: 'POST',
            path: pathOf(timing.url),
            bytes: 0, // 产品的 case 刻意不存请求体 —— 摘要里的体积我们也不知道
            ...(product.modelKey === undefined ? {} : { model: product.modelKey }),
            stream: true,
        },
        response,
        source: { via: 'live' },
    };
    return { item, notes };
}

/** 从任意 JSON 里认出一个产品 case（懒校验：有 turnId 或 timing 才算） */
export function isProductCase(value: unknown): value is ProductCase {
    if (value === null || typeof value !== 'object') return false;
    const cast = value as ProductCase;
    return cast.turnId !== undefined || cast.timing !== undefined;
}
