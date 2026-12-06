// static.ts — 生产式静态服务：把一个目录（renderer 产物）发出去，找不到就当 index.html。
//
// 为什么不挂 vite：dev 的界面是 esbuild + tailwind 编出来的三件产物（build/app/renderer/），
// 没有 HMR 需求时静态发它就够了 —— 单端口、零代理，和 diy2 prod 一个形态。
// 真要 HMR 时，把 vite 以 middleware 挂进同一个 server（diy2 的做法），不用改这里的调用方。

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".map": "application/json; charset=utf-8",
};

/** 目标文件存在且是普通文件（目录 / 越界一律当没有） */
async function fileOf(root: string, pathname: string): Promise<string | null> {
    // 只接受根内路径：`resolve` 之后再比前缀，`..` 与符号链接都挡在这一步
    const target = resolve(join(root, decodeURIComponent(pathname)));
    if (target !== root && !target.startsWith(root + sep)) return null;
    try {
        const info = await stat(target);
        return info.isFile() ? target : null;
    } catch {
        return null;
    }
}

/**
 * 处理一条 GET。返回 true = 这条请求归我（响应已写），false = 交给调用方（404 / 其他路由）。
 */
export async function serveStatic(
    root: string,
    req: IncomingMessage,
    res: ServerResponse,
): Promise<boolean> {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname.startsWith("/api/") || pathname === "/rpc") return false;

    const hit = (await fileOf(root, pathname)) ?? (await fileOf(root, "/index.html"));
    if (hit === null) return false;

    res.statusCode = 200;
    res.setHeader("content-type", MIME[extname(hit).toLowerCase()] ?? "application/octet-stream");
    // 产物带 hash 的不多（index.js 是固定名）⇒ 不缓存，免得改完刷新还是旧的
    res.setHeader("cache-control", "no-store");
    if (req.method === "HEAD") {
        res.end();
        return true;
    }
    await new Promise<void>((done) => {
        const stream = createReadStream(hit);
        stream.on("error", () => {
            res.statusCode = 500;
            res.end("读文件失败");
            done();
        });
        stream.on("end", () => done());
        stream.pipe(res);
    });
    return true;
}
