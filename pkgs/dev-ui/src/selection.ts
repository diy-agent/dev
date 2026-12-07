/**
 * selection.ts —— 「当前选中的那条」+ 「通知」两个 UI 态，走原有的 React-free store。
 *
 * 为什么从 main.tsx 的模块级 `let` 搬出来（##531）：接入 workbench-shell 之后，
 * 选中态要同时被**两处**读 —— 导航（左侧树高亮哪一行）与内容区（中心区域画谁的详情），
 * 它们不在同一棵 React 子树里（导航是 `navRail`，内容区是页模板的 view）。
 * 模块级变量 + 手写 `render()` 只能服务一个渲染入口；store 谁都能订阅。
 *
 * 它不是业务数据（不进主进程快照），所以住 UI 包而不是 dev-core。
 */
import { SnapshotStore } from "./store.js";

/** 选中态：一条 launch、一个外部实例、或一个 worktree（点交叉表的分支行进入） */
export type Selection =
    | { readonly kind: "launch"; readonly key: string; readonly worktree: string }
    | { readonly kind: "external"; readonly pid: number }
    | { readonly kind: "worktree"; readonly path: string }
    | null;

/**
 * 只存**标识**，不存整条对象。
 *
 * 快照每秒刷新一次，存对象等于把某一帧的数据钉在选中态里 —— 详情页会一直显示过期数据
 * （旧版为此专门加过「按 pid 重新查」的补丁）。存 key 之后，渲染时从最新快照重查。
 */
export const selection = new SnapshotStore<Selection>(null);

export function select(sel: Selection): void {
    selection.set(sel);
}

export function selectLaunch(worktree: string, key: string): void {
    selection.set({ kind: "launch", worktree, key });
}

export function selectWorktree(path: string): void {
    selection.set({ kind: "worktree", path });
}

export function selectExternal(pid: number): void {
    selection.set({ kind: "external", pid });
}

/** 同一个选中项不要再写一次（避免每秒快照刷新后 selection.set 反复通知） */
export const sameSelection = (a: Selection, b: Selection): boolean => JSON.stringify(a) === JSON.stringify(b);

// ── 通知（原 useNotices 那套的 store 版）─────────────────────────────────────

export interface Notice {
    readonly id: number;
    readonly text: string;
    readonly at: number;
}

const notices = new SnapshotStore<readonly Notice[]>([]);
let seq = 0;

/** 推一条通知（操作反馈）。只留最近 50 条：这是「刚才干了什么」的回顾，不是审计日志 */
export function notify(text: string): void {
    if (text.trim() === "") return;
    const next: Notice = { id: ++seq, text, at: Date.now() };
    notices.set([...notices.get(), next].slice(-50));
}

export function clearNotices(): void {
    notices.set([]);
}

export { notices };
