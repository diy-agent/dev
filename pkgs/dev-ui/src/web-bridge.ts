// web-bridge.ts — 浏览器侧的页面桥（##531）：自己连 `/rpc`，形状与 Electron 的 preload 桥一致。
//
// 为什么只是一层薄适配：`client.ts` 那套领域客户端只认 `invoke(pageId, method, args)`，
// 所以「换 transport」不用动任何组件 —— 这正是当初把协议收在一个文件里的目的。
//
// 同一根 ws 上挂着两个服务：`diy.dev.web`（页面方法表）与 `diy.dev.fs`（文件能力）。
// fs 那条由调用方把 transport 递给 `fs.ts`（它认 `window.transport`，与 Electron 版同一个入口）。

import { ChannelClientBinding, createScopedClient } from "@diy-agent/rpc";
import { connectWs, WsTransport } from "@diy-agent/rpc/ws/browser";
import { DEV_WEB_PREFIX, devWebRoutes } from "@diy-agent/dev-server/api";

import type { PageBridge } from "./client.js";

export interface WebBridge {
    readonly bridge: PageBridge;
    /** 给 `fs.ts` 用：同一条连接上的 rpc 传输 */
    readonly transport: WsTransport;
    /** 给 agent RPC 客户端用：同一条连接上的客户端绑定（`diy.dev.agent` 与 web/fs 并列） */
    readonly binding: ChannelClientBinding;
}

/** 连本页同源的 `/rpc`（单端口：页面与 rpc 同一个 server） */
export async function createWebBridge(): Promise<WebBridge> {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = await connectWs(`${scheme}//${location.host}/rpc`, { timeoutMs: 5000 });
    const transport = new WsTransport(ws);
    const binding = new ChannelClientBinding(transport);
    const client = createScopedClient({
        api: devWebRoutes,
        client: binding,
        prefix: DEV_WEB_PREFIX,
    });
    return {
        transport,
        binding,
        bridge: {
            invoke: (pageId, method, args) => client.page.invoke({ pageId, method, args }) as Promise<unknown>,
        },
    };
}
