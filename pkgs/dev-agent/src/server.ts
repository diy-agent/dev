// server.ts — 把 agent runtime 绑到 @diy-agent/rpc 的 ServerBinding 上（Node 侧）。
//
// 只做「rpc 调用 ↔ runtime 命令/快照」的桥：传输细节（ws / 内存 / ipc）由 binding 决定，
// 与 @diy-agent/agent-runtime 的 HTTP handler 是两条并列的传输实现（错误语义一致：
// stream 中途失败直接抛出 → rpc 的 end 帧带 error，客户端合成 run.failed）。

import type { ServerBinding } from "@diy-agent/rpc";
import type { AgentRuntime, Observable } from "@diy-agent/agent-runtime";
import type { AgentCommand } from "@diy-agent/agent-protocol";

import { DEV_AGENT_PREFIX, agentApi } from "./api.js";

export interface AgentRpcOptions {
    /** 一个 runtime（store / modelStore / agents 都在里面）；跨连接共用 */
    readonly runtime: AgentRuntime;
    /** `cancel` 用的 agentId（run.cancel 不走 adapter，但仍要过同一条命令面；缺省 assistant） */
    readonly agentId?: string;
}

/** 把 Observable（cold，订阅才跑）翻成 AsyncIterable（rpc server-stream 拉模式） */
function streamOf<T>(source: Observable<T>, signal: AbortSignal): AsyncGenerator<T> {
    const queue: T[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;

    const notify = (): void => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
    };

    let subscription: { unsubscribe(): void } | undefined;
    const onAbort = (): void => {
        done = true;
        subscription?.unsubscribe();
        notify();
    };
    if (signal.aborted) {
        done = true;
    } else {
        signal.addEventListener("abort", onAbort, { once: true });
    }

    if (!done) {
        subscription = source.subscribe({
            next: (value) => {
                queue.push(value);
                notify();
            },
            complete: () => {
                done = true;
                notify();
            },
            error: (error) => {
                failure = error;
                done = true;
                notify();
            },
        });
    }

    return (async function* () {
        try {
            for (;;) {
                while (queue.length > 0) yield queue.shift()!;
                if (done) {
                    if (failure !== undefined) throw failure;
                    break;
                }
                await new Promise<void>((resolve) => {
                    wake = resolve;
                });
            }
        } finally {
            signal.removeEventListener("abort", onAbort);
            subscription?.unsubscribe();
        }
    })();
}

/** 把 agent RPC 挂到 binding（与 dev-fs / dev-web 并列，同一条 ws 连接） */
export function bindAgentRpc(binding: ServerBinding, options: AgentRpcOptions): void {
    const { runtime } = options;
    const agentId = options.agentId ?? "assistant";

    binding.use({
        prefix: DEV_AGENT_PREFIX,
        api: agentApi,
        handlers: {
            snapshot: async ({ input }: { input: { threadId: string } }) => runtime.snapshot(input.threadId),
            command: async function* ({
                input,
                signal,
            }: {
                input: { threadId: string; agentId?: string; command: unknown };
                signal: AbortSignal;
            }) {
                const source = runtime.command({
                    threadId: input.threadId,
                    ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
                    command: input.command as AgentCommand,
                });
                yield* streamOf(source, signal);
            },
            cancel: async ({ input }: { input: { threadId: string } }) => {
                const source = runtime.command({
                    threadId: input.threadId,
                    agentId,
                    command: { type: "run.cancel" },
                });
                await new Promise<void>((resolve) => {
                    source.subscribe({
                        complete: () => resolve(),
                        error: () => resolve(),
                    });
                });
                return { ok: true };
            },
        },
    });
}
