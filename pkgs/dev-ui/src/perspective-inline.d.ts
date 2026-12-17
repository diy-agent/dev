// Perspective 的 `*.inline.js` 入口是打包后的 JS（npm 包里没有它们的 .d.ts）：
// 只声明我们用到的那一点面；普通入口（`@finos/perspective` 等）自带的类型不用这里管。
// ⚠️ apps/dev/tsconfig.json 也要把本文件加进 include（它跟着 import 解析到 dev-ui 源码，
//    但 include 之外的 ambient .d.ts 不会被加载）。

declare module "@finos/perspective/dist/esm/perspective.inline.js" {
    export interface PerspectiveTable {
        replace(input: unknown): Promise<void>;
    }
    export interface PerspectiveClient {
        table(input: unknown): Promise<PerspectiveTable>;
    }
    const perspective: { worker(): Promise<PerspectiveClient> };
    export default perspective;
}

declare module "@finos/perspective-viewer/dist/esm/perspective-viewer.inline.js";
