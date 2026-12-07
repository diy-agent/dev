/**
 * harness.tsx —— UI 意图测试的**装配器**（##518）
 *
 * 装配的是**真的那部分**：
 *   · 真 `SnapshotStore` / 真 `SlotRegistry` / 真 `createDevClient`（组件里的 client.ts 那层封装被测到）；
 *   · 真 React 组件（`App`），真点击。
 * 只替身一处：page 桥（`bridge.invoke`）—— 它背后是 Electron IPC，测试里换成脚本化 handler，
 * 顺手把「调了哪个方法、带什么参数」记下来（`calls`），这就是 UI 层最该断言的契约。
 */
import { render, type RenderResult } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CommandSession, DevSnapshot, LaunchStatus } from "@diy-agent/dev-core/shared";
import { App, LaunchList } from "../app.js";
import { selection } from "../selection.js";
import type { Selection } from "../selection.js";
import { createDevClient, type PageBridge } from "../client.js";
import { SlotRegistry } from "../slots.js";
import { SnapshotStore } from "../store.js";

export interface Call {
    readonly method: string;
    readonly args: unknown;
}

export interface RenderUiOptions {
    readonly snapshot: DevSnapshot;
    readonly session?: CommandSession | null;
    /** 方法名 → 返回值（没写的直接抛：**没实现的动作一调就红**，不静默） */
    readonly handlers?: Partial<Record<string, (args: unknown) => unknown>>;
}

export interface Ui {
    /** 所有经 page 桥发出的调用（顺序保留） */
    readonly calls: readonly Call[];
    /** 换一份快照并重画（模拟轮询拿到新数据） */
    rerender(next: DevSnapshot): void;
    /** 查看当前界面文本（用户看得到的东西） */
    text(): string;
    /** 设选中态（生产里由导航写 store；测试直接写同一处） */
    select(sel: Selection): void;
    readonly user: ReturnType<typeof userEvent.setup>;
    readonly result: RenderResult;
    unmount(): void;
}

export function renderUi(options: RenderUiOptions): Ui {
    const calls: Call[] = [];
    const handlers = options.handlers ?? {};
    const bridge: PageBridge = {
        async invoke(_pageId: string, method: string, args?: unknown): Promise<unknown> {
            calls.push({ method, args });
            const handler = handlers[method];
            if (handler === undefined) throw new Error(`测试没给 handler：${method}（不该被调用）`);
            return handler(args);
        },
    };
    const client = createDevClient(bridge, "dev");
    const store = new SnapshotStore<DevSnapshot | null>(options.snapshot);
    const session = new SnapshotStore<CommandSession | null>(options.session ?? null);
    const slots = new SlotRegistry();
    const ctx = { store, session, slots, client };

    const user = userEvent.setup();
    // 选中态住在 `selection.ts` 的 store 里（生产也是），测前清一次别串味
    selection.set(null);
    /**
     * 渲染**两块**，与生产一致：导航（`LaunchList`）+ 详情（`App`）。
     *
     * 生产里这两块由 workbench 壳分成 `navRail` 与中心区域两个渲染入口（##531），
     * 只渲染 `App` 就等于测一个壳里不存在的界面 —— 点击 chip 无处可点。
     */
    const result = render(
        <>
            <LaunchList ctx={ctx} />
            <App ctx={ctx} />
        </>,
    );
    return {
        calls,
        user,
        result,
        text: () => document.body.textContent ?? "",
        rerender: (next: DevSnapshot) => {
            store.set(next);
        },
        select: (sel: Selection) => {
            selection.set(sel);
        },
        unmount: () => result.unmount(),
    };
}

/** 找一条 launch 的按钮（按可访问名；找不到 = 用户也找不到，这就是失败） */
export function chipFor(scope: HTMLElement, name: string): HTMLElement {
    const all = [...scope.querySelectorAll<HTMLElement>("button")];
    const hit = all.find((el) => (el.textContent ?? "").trim().startsWith(name));
    if (hit === undefined) throw new Error(`界面上找不到「${name}」按钮（现有：${all.map((e) => e.textContent).join(" | ")}）`);
    return hit;
}

export { type LaunchStatus };
