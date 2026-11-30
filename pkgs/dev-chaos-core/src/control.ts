// control.ts —— 指挥代理的**客户端**（dev UI / CLI 都用它，不各自拼 fetch）。
//
// 为什么客户端也放在 core：UI（dev 启动器里那页）与 CLI 必须发一模一样的请求，
// 各写一份迟早出现「UI 能 apply、CLI 不行」这种哑谜。

export interface ControlState {
    readonly description: string;
    readonly chaos: { faults: string[]; failFirst: number | null; everyNth: number | null };
    readonly requests: number;
    readonly cases: number;
    readonly triggers: { at: number; path: string; model?: string; fault: string }[];
}

/** 指向某个代理的指挥客户端（`baseUrl` 形如 `http://127.0.0.1:4517`） */
export function startControlClient(baseUrl: string): {
    apply: (input: { faults?: string | readonly string[]; failFirst?: number; everyNth?: number }) => Promise<ControlState>;
    off: () => Promise<ControlState>;
    state: () => Promise<ControlState>;
} {
    const root = baseUrl.replace(/\/$/, '');
    const call = async (path: string, init?: RequestInit): Promise<ControlState> => {
        const res = await fetch(`${root}${path}`, init);
        const body = (await res.json()) as unknown;
        if (!res.ok) throw new Error(`chaos 控制失败（HTTP ${String(res.status)}）：${JSON.stringify(body)}`);
        return body as ControlState;
    };
    return {
        apply: (input) => call('/__chaos/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }),
        off: () => call('/__chaos/off', { method: 'POST' }),
        state: () => call('/__chaos/state'),
    };
}
