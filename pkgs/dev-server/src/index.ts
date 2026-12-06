// index.ts — dev 的 web 形态服务端（##531）。
//
// 组装点在 `apps/dev/server.ts`（它知道有哪些页面）；本包只提供「HTTP + WS + 静态」这层骨架。
// 对 electron 零依赖 —— 这正是它存在的理由（`@diy-agent/workbench` 的入口 import electron，
// 纯 node 进程用不了）。

export { DEV_WEB_PREFIX, devWebRoutes } from "./api.js";
export { startDevServer } from "./server.js";
export type { DevServer, DevServerOptions, PageContribution, PageInfo, PageMethod } from "./server.js";
