/**
 * rpc.test.ts — agent RPC 传输的往返测试（内存 transport，不碰 ws / 真模型）。
 *
 * 伪造一个最小 runtime（只实现 snapshot / command），验证：
 *   · snapshot 走 unary；
 *   · command 走 server-stream，事件逐条到客户端，新客户端受理即返；
 *   · 短命令（compact）等流收完才 resolve；
 *   · cancel 会把 run.cancel 交给 runtime。
 */
import { describe, expect, it } from "vitest";
import { ChannelClientBinding, ChannelServerBinding, createMemTransportPair } from "@diy-agent/rpc";
import type { AgentRuntime } from "@diy-agent/agent-runtime";
import type { AgentCommand, AgentEvent, AgentSnapshot } from "@diy-agent/agent-protocol";

import { bindAgentRpc } from "../src/server.js";
import { createRpcAgentClient } from "../src/client.js";

interface Yields {
    readonly events: AgentEvent[];
    readonly delayMs?: number;
}

function fakeRuntime(yields: Yields): { runtime: AgentRuntime; calls: Array<{ threadId: string; command: AgentCommand }> } {
    const calls: Array<{ threadId: string; command: AgentCommand }> = [];
    const runtime = {
        store: {},
        snapshot: async (threadId: string): Promise<AgentSnapshot> =>
            ({ threadId, items: [], seq: 0, running: false }) as unknown as AgentSnapshot,
        command: (input: { threadId: string; command: AgentCommand }) => {
            calls.push({ threadId: input.threadId, command: input.command });
            return {
                subscribe(observer: { next?: (e: AgentEvent) => void; complete?: () => void }) {
                    let stopped = false;
                    void (async () => {
                        for (const event of yields.events) {
                            if (stopped) return;
                            if ((yields.delayMs ?? 0) > 0) {
                                await new Promise((resolve) => setTimeout(resolve, yields.delayMs));
                            }
                            if (stopped) return;
                            observer.next?.(event);
                        }
                        if (!stopped) observer.complete?.();
                    })();
                    return {
                        unsubscribe: () => {
                            stopped = true;
                        },
                    };
                },
            };
        },
    } as unknown as AgentRuntime;
    return { runtime, calls };
}

function connect(runtime: AgentRuntime): ReturnType<typeof createRpcAgentClient> {
    const pair = createMemTransportPair();
    const server = new ChannelServerBinding(pair.serverTx);
    const clientBinding = new ChannelClientBinding(pair.clientTx);
    bindAgentRpc(server, { runtime });
    return createRpcAgentClient(clientBinding);
}

describe("agent RPC 传输", () => {
    it("snapshot 走 unary，原样回来", async () => {
        const { runtime } = fakeRuntime({ events: [] });
        const client = connect(runtime);
        const snapshot = await client.snapshot("assistant");
        expect(snapshot.threadId).toBe("assistant");
        expect(snapshot.items).toEqual([]);
    });

    it("user.message：事件按序到 onEvent，post 受理即返（不挂到轮结束）", async () => {
        const events: AgentEvent[] = [
            { type: "run.started", runId: "r1", at: 1 },
            { type: "text.delta", runId: "r1", delta: "你好" },
            { type: "run.finished", runId: "r1", reason: "done" },
        ];
        const { runtime, calls } = fakeRuntime({ events, delayMs: 5 });
        const client = connect(runtime);

        const got: AgentEvent[] = [];
        let resolved = false;
        const done = client
            .post({ threadId: "assistant", agentId: "assistant", command: { type: "user.message", text: "hi" } }, (e) => {
                got.push(e);
            })
            .then(() => {
                resolved = true;
            });
        await done;
        // 受理即返：promise 落定时事件还没跑完（有 delayMs）
        expect(resolved).toBe(true);
        expect(got.length).toBe(0);

        // 等后台流跑完
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(got.map((e) => e.type)).toEqual(["run.started", "text.delta", "run.finished"]);
        expect(calls[0]?.command).toEqual({ type: "user.message", text: "hi" });
    });

    it("短命令（compact）等流收完才 resolve", async () => {
        const { runtime } = fakeRuntime({ events: [{ type: "notice", kind: "compacted", text: "ok" }], delayMs: 5 });
        const client = connect(runtime);
        const got: AgentEvent[] = [];
        await client.post({ threadId: "assistant", command: { type: "compact", keepTurns: 2 } }, (e) => {
            got.push(e);
        });
        expect(got.map((e) => e.type)).toEqual(["notice"]);
    });

    it("cancel 把 run.cancel 交给 runtime", async () => {
        const { runtime, calls } = fakeRuntime({ events: [] });
        const client = connect(runtime);
        await client.cancel?.("assistant");
        expect(calls[0]).toMatchObject({ threadId: "assistant", command: { type: "run.cancel" } });
    });
});
