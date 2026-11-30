// spec.ts —— 故障剧本的解析与描述。
//
// 一句话：把 `epipe` / `headers-delay=120s` / `mid-stream-reset@5` 这类人写的东西变成结构化剧本。
//
// 为什么放在 dev 仓而不是产品里：这是**开发期**才需要的能力（复现低频高损故障）。
// 产品那边只认一个 baseURL，把地址指到本代理上就行 —— 一行产品代码都不用改，
// 也不会让「怎么打故障」这种问题长进产品里。

/** 一次注入的剧本；`undefined` = 不注入（纯转发） */
export type FaultSpec =
    /** 读完请求头就掐连接 —— 客户端在写请求体时拿到 EPIPE / ECONNRESET（复现 `Cannot connect to API: write EPIPE`） */
    | { kind: 'epipe' }
    /** 拖这么久才把响应交回去（复现首包长尾：实测过 96.5s / 120.3s）；毫秒 */
    | { kind: 'headers-delay'; ms: number }
    /** 响应体吐够 N 块后掐断（复现「流到一半没了」） */
    | { kind: 'mid-stream-reset'; afterChunks: number }
    /** 直接回一个 HTTP 错误（复现 429 限流 / 401 鉴权 / 500 上游炸），带 JSON 错误体 */
    | { kind: 'status'; status: number }
    /** 200 但流里一个字节都没有（复现「空响应」） */
    | { kind: 'empty' }
    /** 块之间拖这么久（复现「吐着吐着哑了」，测 idle 判死与进度档位） */
    | { kind: 'slow-chunks'; betweenMs: number };

export interface ChaosOptions {
    /** 剧本（可多条，同时生效：先按顺序判，一条命中就走那条） */
    readonly faults?: readonly FaultSpec[];
    /**
     * 只对**前 N 个请求**注入，之后老老实实转发。
     *
     * 为什么需要：要验「重试真的把这一轮救回来了」，就必须 `第 1 次坏、第 2 次好`；
     * 全程坏只能验「最终报错」那一半。`0`/缺省 = 全程注入。
     */
    readonly failFirst?: number;
    /** 每 N 个请求坏一次（缺省/0/1 = 每个都坏） */
    readonly everyNth?: number;
    /**
     * 命中多少次后自动失效。
     *
     * 加这个的理由是「忘了关」：注入一开，人过一会儿就忘了自己开过，然后以为产品坏了。
     * 面板/CLI 都能设，`state` 里能看到还剩几次。
     */
    readonly maxHits?: number;
}

const PATTERN = /^(epipe|headers-delay|mid-stream-reset|status|empty|slow-chunks)(?:[=@](.+))?$/;

/** `120s` / `1.5s` / `250ms` / `120000` → 毫秒 */
export function parseDuration(text: string): number | undefined {
    const m = /^(\d+(?:\.\d+)?)(ms|s)?$/i.exec(text.trim());
    if (m === null) return undefined;
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value < 0) return undefined;
    return m[2]?.toLowerCase() === 's' ? Math.round(value * 1000) : Math.round(value);
}

/**
 * 解析一条剧本。认不出来返回 `undefined`（**不抛**：命令行工具配错了该给出用法提示，
 * 而不是让整个代理起不来）。
 */
export function parseFault(raw: string): FaultSpec | undefined {
    const m = PATTERN.exec(raw.trim());
    if (m === null) return undefined;
    const [, kind, arg] = m;
    if (kind === 'epipe') return { kind: 'epipe' };
    if (kind === 'empty') return { kind: 'empty' };
    if (arg === undefined) return undefined;
    if (kind === 'status') {
        const status = Number(arg);
        return Number.isInteger(status) && status >= 400 && status <= 599 ? { kind: 'status', status } : undefined;
    }
    if (kind === 'slow-chunks') {
        const betweenMs = parseDuration(arg);
        return betweenMs === undefined ? undefined : { kind: 'slow-chunks', betweenMs };
    }
    if (kind === 'headers-delay') {
        const ms = parseDuration(arg);
        return ms === undefined ? undefined : { kind: 'headers-delay', ms };
    }
    const n = Number(arg);
    return Number.isFinite(n) && n >= 1 ? { kind: 'mid-stream-reset', afterChunks: Math.floor(n) } : undefined;
}

/** 逗号分隔的多条剧本：`epipe,headers-delay=2s` */
export function parseFaults(raw: string | undefined): FaultSpec[] {
    if (raw === undefined || raw.trim() === '') return [];
    return raw
        .split(',')
        .map((item) => parseFault(item))
        .filter((item): item is FaultSpec => item !== undefined);
}

/** 给日志 / 界面看的一句话 */
export function describeFaults(faults: readonly FaultSpec[], failFirst?: number): string {
    if (faults.length === 0) return '不注入（纯代理）';
    const body = faults
        .map((fault) => {
            switch (fault.kind) {
                case 'epipe':
                    return '掐连接（客户端写请求体时得 EPIPE）';
                case 'headers-delay':
                    return `响应头延迟 ${String(fault.ms)}ms`;
                case 'mid-stream-reset':
                    return `吐 ${String(fault.afterChunks)} 块后断流`;
                case 'status':
                    return `直接回 HTTP ${String(fault.status)}`;
                case 'empty':
                    return '回一个空响应体';
                case 'slow-chunks':
                    return `块之间拖 ${String(fault.betweenMs)}ms`;
            }
        })
        .join(' + ');
    return failFirst === undefined || failFirst <= 0 ? body : `${body}（只对前 ${String(failFirst)} 个请求）`;
}

/**
 * 这一次请求该不该注入。
 *
 * 顺序：先看「已经来过几个请求」（`failFirst`），再取剧本里**第一条**能用的。
 * 注意 `epipe` 与另外两条的时机不同：它发生在**读请求体之前**，另两条在拿到上游响应之后。
 */
export function faultForRequest(options: ChaosOptions, requestIndex: number): FaultSpec | undefined {
    if (options.failFirst !== undefined && options.failFirst > 0 && requestIndex >= options.failFirst) return undefined;
    // 每 N 个请求坏一次（N=3 ⇒ 第 0、3、6… 个）：用来造「偶发」而不是「必坏」
    if (options.everyNth !== undefined && options.everyNth > 1 && requestIndex % options.everyNth !== 0) return undefined;
    // 剧本按顺序取**第一条**：多条同时给时，先写的说了算（避免两个脚本互相打架时结果不可预期）
    return options.faults?.[0];
}
