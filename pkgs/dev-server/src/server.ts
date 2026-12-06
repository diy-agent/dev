// server.ts — dev 的 web 形态：一个 HTTP server 同时发页面与 /rpc。
//
// 端口 - 路由 - 通道三件事就这些：
//   GET /            静态（renderer 产物，见 ./static）
//   GET /api/info    身份（探活：`dev web` 复用判断；也给人 `curl` 看）
//   WS  /rpc         rpc（页面方法表 `diy.dev.web.*` + 调用方挂上来的服务，如 dev-fs）
//
// 为什么只有一条 WS 而不是每条 HTTP 一个接口：页面现在是每秒轮询 snapshot（Electron 时代就这样），
// 几十个 unary 调用挤在 HTTP 上很快就撞同源 6 连接上限；一条 ws 上开多条调用是 rpc 层已经做好的事
// （diy2 server/rpc.ts 的判据，同一个理由）。
//
// 不认识任何具体页面：pages 由调用方（apps/dev 的 server 入口）传进来，方法表来自页面自己。

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { ChannelServerBinding } from "@diy-agent/rpc";
import { WsTransport } from "@diy-agent/rpc/ws";
import { WebSocketServer } from "ws";

import { DEV_WEB_PREFIX, devWebRoutes } from "./api.js";
import { serveStatic } from "./static.js";

/** 页面身份：与 dev-page 的 `PageContribution` 同形（不 import 那个包，避免把业务拖进服务端骨架） */
export interface PageInfo {
    readonly id: string;
    readonly title: string;
    readonly icon?: string;
    readonly group?: string;
}

/** 页面方法：参数原样来自浏览器，返回值必须能 JSON 序列化 */
export type PageMethod = (args: unknown) => unknown | Promise<unknown>;

export interface PageContribution extends PageInfo {
    readonly methods?: Readonly<Record<string, PageMethod>>;
}

export interface DevServerOptions {
    /** 页面清单（页面方法表也在里面） */
    readonly pages: readonly PageContribution[];
    /** renderer 产物目录（index.html / index.js / index.css） */
    readonly rendererDir: string;
    /** 缺省 0 = 内核分配（`dev web` 会把实际端口打出来） */
    readonly port?: number;
    /** 缺省 127.0.0.1：这是本机工具，不对外 */
    readonly host?: string;
    /** 数据根（`/api/info` 自报，实例身份的一部分） */
    readonly home: string;
    /** 仓库根（多 worktree 时人认得出是哪个） */
    readonly worktree: string;
    readonly version?: string;
    /** 同一条 ws 连接上再挂服务（dev-fs 等）：每个连接调一次，自己做 teardown 就 return 一个函数 */
    readonly bind?: (binding: ChannelServerBinding) => (() => void) | void;
    readonly log?: (line: string) => void;
}

export interface DevServer {
    readonly port: number;
    readonly url: string;
    readonly close: () => Promise<void>;
}

const RPC_PATH = "/rpc";

export async function startDevServer(options: DevServerOptions): Promise<DevServer> {
    const log = options.log ?? ((line: string): void => console.log(line));
    const host = options.host ?? "127.0.0.1";
    const byId = new Map(options.pages.map((page) => [page.id, page]));
    const startedAt = new Date().toISOString();

    const listPages = (): PageInfo[] =>
        options.pages.map(({ id, title, icon, group }) => ({
            id,
            title,
            ...(icon === undefined ? {} : { icon }),
            ...(group === undefined ? {} : { group }),
        }));

    const invoke = async (pageId: string, method: string, args?: unknown): Promise<unknown> => {
        const page = byId.get(pageId);
        if (page === undefined) throw new Error(`没有这个页面：${pageId}`);
        const fn = page.methods?.[method];
        if (typeof fn !== "function") throw new Error(`页面 ${pageId} 没有方法 ${method}`);
        return fn(args);
    };

    let actualPort = options.port ?? 0;
    const info = {
        pid: process.pid,
        worktree: options.worktree,
        home: options.home,
        renderer: options.rendererDir,
        startedAt,
        version: options.version ?? "0.1.0",
    };

    const server: Server = createServer((req, res) => {
        void (async () => {
            // /api/info：身份自述。探活与 curl 都走它（Electron 版是 workbench 的实例注册表）
            if (req.method === "GET" && (req.url ?? "").split("?")[0] === "/api/info") {
                res.statusCode = 200;
                res.setHeader("content-type", "application/json; charset=utf-8");
                res.setHeader("cache-control", "no-store");
                res.end(JSON.stringify({ ...info, port: actualPort }));
                return;
            }
            if (await serveStatic(options.rendererDir, req, res)) return;
            res.statusCode = 404;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end("not found");
        })().catch((error: unknown) => {
            res.statusCode = 500;
            res.end(error instanceof Error ? error.message : String(error));
        });
    });

    // ── WS：一条连接 = 一个 ChannelServerBinding ─────────────────────────
    const wss = new WebSocketServer({ noServer: true });
    const cleanups = new Set<() => void>();

    const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
        const path = new URL(req.url ?? "/", "http://localhost").pathname;
        if (path !== RPC_PATH) {
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            const binding = new ChannelServerBinding(new WsTransport(ws));
            binding.use({
                prefix: DEV_WEB_PREFIX,
                api: devWebRoutes,
                handlers: {
                    info: () => info,
                    page: {
                        list: () => listPages(),
                        invoke: ({ input }: { input: { pageId: string; method: string; args?: unknown } }) =>
                            invoke(input.pageId, input.method, input.args),
                    },
                },
            });
            const extra = options.bind?.(binding);
            const drop = (): void => {
                if (typeof extra === "function") extra();
                binding.destroy();
            };
            cleanups.add(drop);
            ws.on("close", () => {
                cleanups.delete(drop);
                drop();
            });
            ws.on("error", () => {
                /* 客户端断开是常态（关标签页）：错误由 close 收口 */
            });
        });
    };
    server.on("upgrade", handleUpgrade);

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => reject(error);
        server.once("error", onError);
        server.listen(options.port ?? 0, host, () => {
            server.off("error", onError);
            resolve();
        });
    });

    const address = server.address() as AddressInfo | null;
    actualPort = address?.port ?? actualPort;
    const url = `http://${host}:${String(actualPort)}`;
    log(`[dev] web 已起：${url}（pid=${String(process.pid)} home=${options.home}）`);

    const close = async (): Promise<void> => {
        for (const drop of [...cleanups]) drop();
        await new Promise<void>((resolve) => {
            // 先掐客户端：ws 连接不断，server.close 会一直等
            for (const client of wss.clients) client.terminate();
            wss.close(() => resolve());
            server.close(() => resolve());
        });
    };

    return { port: actualPort, url, close };
}
