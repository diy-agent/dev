// client.ts — RPC 版 AgentClient：把 agent-ui / AgentProvider 接上 dev 的 rpc 通道。
//
// 与 @diy-agent/agent-client 的 createHttpClient 同契约（同一个 AgentClient 接口）：
//   · snapshot(threadId)                 → unary `diy.dev.agent.snapshot`
//   · post(input, onEvent, signal)      → server-stream `command`
//   · cancel(threadId)                  → unary `diy.dev.agent.cancel`
// 没有 watch（可选能力）：dev 只有单页面单会话，post 那条流已经覆盖本轮的全部事件。

import { createScopedClient, type ClientBinding } from "@diy-agent/rpc";
import type { AgentClient, AgentPostInput } from "@diy-agent/agent-client";
import type { AgentEvent, AgentSnapshot } from "@diy-agent/agent-protocol";

import { DEV_AGENT_PREFIX, agentApi } from "./api.js";

/** 一个带 runId 的事件：流中途断掉时用来合成 run.failed */
function runIdOf(event: AgentEvent): string | undefined {
    if (typeof event !== "object" || event === null || !("runId" in event)) return undefined;
    const value = (event as { runId?: unknown }).runId;
    return typeof value === "string" && value !== "" ? value : undefined;
}

export function createRpcAgentClient(client: ClientBinding): AgentClient {
    const rpc = createScopedClient({ api: agentApi, client, prefix: DEV_AGENT_PREFIX });

    const post: AgentClient["post"] = async (
        input: AgentPostInput,
        onEvent: (event: AgentEvent) => void,
        signal?: AbortSignal,
    ): Promise<void> => {
        const handle = await rpc.command(
            {
                threadId: input.threadId,
                agentId: input.agentId,
                command: input.command,
            },
            signal === undefined ? undefined : { signal },
        );

        let lastRunId = "";
        const feed = async (): Promise<void> => {
            for await (const raw of handle) {
                const event = raw as AgentEvent;
                const runId = runIdOf(event);
                if (runId !== undefined) lastRunId = runId;
                onEvent(event);
            }
        };

        if (input.command.type === "user.message") {
            // 受理即返：流在后台继续喂 onEvent（与 createHttpClient 同语义）
            void feed().catch((error: unknown) => {
                if (signal?.aborted === true) return;
                console.error("[dev-agent] command stream failed:", error);
                onEvent({
                    type: "run.failed",
                    runId: lastRunId,
                    message: error instanceof Error ? error.message : String(error),
                });
            });
            return;
        }
        // 短命令：等流收完才 resolve（调用方随后会拉 snapshot）
        await feed();
    };

    return {
        async snapshot(threadId: string): Promise<AgentSnapshot> {
            return (await rpc.snapshot({ threadId })) as AgentSnapshot;
        },
        post,
        async cancel(threadId: string): Promise<void> {
            await rpc.cancel({ threadId });
        },
    };
}
