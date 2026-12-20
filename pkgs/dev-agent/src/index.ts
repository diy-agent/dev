// index.ts — @diy-agent/dev-agent 的浏览器安全出口（api + client）。
// 服务端绑定在 `@diy-agent/dev-agent/server`（Node 侧，依赖 agent-runtime 的类型）。

export { DEV_AGENT_PREFIX, agentApi } from "./api.js";
export { createRpcAgentClient } from "./client.js";
