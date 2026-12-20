// api.ts — dev 的 agent RPC 契约（@diy-agent/rpc）：替代 HTTP+NDJSON 的传输面。
//
// 与 agent-protocol 的分工：agent-protocol 定的是**事件形状**（AgentSnapshot / AgentEvent /
// AgentCommand）；这里只定「怎么在线路上送达」—— 方法名、入参、是 unary 还是 server-stream。
// 前缀 `diy.dev.agent` 与 `diy.dev.web` / `diy.dev.fs` 并列，挂在同一条 ws 连接上。
// ⚠️ 前缀与方法名是跨进程契约：改名 = 老客户端全挂。

import { RpcSchema } from "@diy-agent/rpc";
import { z } from "zod";

/** 服务前缀：两端必须一致（客户端在 client.ts 用同一个常量） */
export const DEV_AGENT_PREFIX = "diy.dev.agent";

export const agentApi = RpcSchema.group({
    desc: "dev agent — 悬浮助手的 agent 会话（RPC 传输）",
    children: {
        /** 拉一条线程的快照（首屏 / 重连 / 重放） */
        snapshot: RpcSchema.unary({
            desc: "拉一条线程的快照（AgentSnapshot）",
            input: { threadId: z.string() },
            output: z.unknown(),
        }),
        /**
         * 提交一条命令；事件通过同一条 server-stream 回推（受理即返）：
         * `user.message` 的流会一直开到本轮结束，其余命令（compact / model.set / run.cancel…）
         * 收完一条流即结束。
         */
        command: RpcSchema.serverStream({
            desc: "提交 agent 命令并按事件流回推（AgentEvent）",
            input: {
                threadId: z.string(),
                agentId: z.string().optional(),
                command: z.unknown(),
            },
            output: z.unknown(),
        }),
        /** 取消某条线程当前轮（等价于 post run.cancel） */
        cancel: RpcSchema.unary({
            desc: "取消某条线程当前轮",
            input: { threadId: z.string() },
            output: z.object({ ok: z.boolean() }),
        }),
    },
});
