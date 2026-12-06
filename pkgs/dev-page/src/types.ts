// types.ts — 页面贡献的形状（本包自己的定义）。
//
// 为什么不再 import `@diy-agent/workbench` 的类型（##531）：那个包的入口 import electron，
// 纯 node 进程（`dev web` 的 server）一加载就炸。形状本来只有四个字段，抄一份比拖一个
// Electron 依赖便宜；而且语义上「一个页面 = id/title/方法表」是 dev-page 的契约，
// 不该由某个宿主包定义。

/** 页面在主进程 / server 侧的一个方法：参数原样来自浏览器，返回值必须能被 JSON 序列化 */
export type PageMethod = (args: unknown) => unknown | Promise<unknown>;

/** 一个页面贡献：`id` + 展示身份 + 方法表 */
export interface PageContribution {
    readonly id: string;
    readonly title: string;
    /** 侧栏图标（emoji / 单字；缺省 = 标题首字） */
    readonly icon?: string;
    /** 侧栏分组名（缺省 = 未分组） */
    readonly group?: string;
    /** 方法表：按方法名查这里 */
    readonly methods?: Readonly<Record<string, PageMethod>>;
}
