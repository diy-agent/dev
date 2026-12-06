// api.ts — dev web 的服务端契约（**唯一真源**）。
//
// 与 `@diy-agent/workbench` 的 `page.list` / `page.invoke` 同形 —— 那套语义在 Electron 里已经跑了很久，
// web 形态不发明新东西，只把 transport 从 IPC 换成 WebSocket（浏览器里没有 ipcRenderer）。
//
// 前缀 `diy.dev.web`：和 dev-fs 的 `diy.dev.fs` 并列，同一个 ws 连接上挂两个服务。
// ⚠️ 模块名与方法路径是跨进程契约：改名 = 老页面全挂。

import { RpcSchema } from "@diy-agent/rpc";
import { z } from "zod";

/** 页面身份（侧栏 / 导航用） */
const pageInfo = z.object({
    id: z.string(),
    title: z.string(),
    icon: z.string().optional(),
    group: z.string().optional(),
});

export const devWebRoutes = RpcSchema.group({
    children: {
        /** 我是谁：身份探活 + 页面自述（`dev web` 复用判断、浏览器首屏都靠它） */
        info: RpcSchema.unary({
            input: {},
            output: z.object({
                pid: z.number(),
                worktree: z.string(),
                home: z.string(),
                renderer: z.string(),
                startedAt: z.string(),
                version: z.string(),
            }),
        }),
        page: RpcSchema.group({
            children: {
                /** 有哪些页面 */
                list: RpcSchema.unary({ input: {}, output: z.array(pageInfo) }),
                /**
                 * 调某个页面的一个方法。
                 *
                 * `args` 故意是 unknown —— 每个方法自己的形状由页面定义（与 Electron 版一致）。
                 * rpc 层只保证送达。
                 */
                invoke: RpcSchema.unary({
                    input: { pageId: z.string(), method: z.string(), args: z.unknown().optional() },
                    output: z.unknown(),
                }),
            },
        }),
    },
});

/** 服务前缀：两端必须一致（客户端在 dev-ui 的 web-bridge.ts 里用同一个常量） */
export const DEV_WEB_PREFIX = "diy.dev.web";
