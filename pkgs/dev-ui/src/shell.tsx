/**
 * shell.tsx —— dev 启动器的**壳装配**（##531）：页模板 + 视图 + 导航 + 标题栏贡献。
 *
 * 和 diy2 的 `workbench/App.tsx` 是同一套分层，只是这里只有一页：
 *
 *   ShellFrame            整屏 column（包提供）
 *     └ Workbench         标题栏 + 导航 + 骨架（包提供）
 *         ├ navRail       导航（本文件给：应用树）
 *         └ 页模板         区域（本文件给：applications / side / metrics）
 *
 * **壳不认识 dev 的业务**：它不知道什么是 launch / worktree / 外部实例 —— 那些只出现在
 * 本文件的模板与视图里。包只管「一页有哪些区域、区域里放哪些 view、怎么收起展开」。
 *
 * 为什么不再自己画标题栏（原来 `chrome.tsx` 的 `TitleBar`，已删）：那套手写的「页面 tab + 通知」
 * 条与壳的标题栏是**同一个位置的两套真源**。现在页面 tab 变成导航里的分组，
 * 通知变成标题栏右端的一颗工具按钮，底部状态栏去掉（在跑几条导航头部已有）。
 */
import { useEffect, useMemo, useState } from "react";

import {
    area,
    definePage,
    defineView,
    ShellFrame,
    useChrome,
    usePageWorkbench,
    Workbench,
    type PageDef,
    type ViewDef,
    type WindowContribution,
} from "@diy-agent/workbench-shell";
import { Bell, FolderTree, Gauge } from "lucide-react";

import { ActivityPage } from "./activity.js";
import { AnalysisPage } from "./analysis.js";
import { App, LaunchList, useStoreSlice, type UiContext } from "./app.js";
import { MetricsPage } from "./metrics.js";
import { TracesPage } from "./traces.js";
import { FilesViewPage } from "./worktrees.js";
import { clearNotices, notices, notify, selectWorktree, selection as selectionStore } from "./selection.js";

// ── 页模板 ────────────────────────────────────────────────────────────────────

/**
 * 一页三块区域。
 *
 * | 区域 | 槽位 | 放什么 |
 * |---|---|---|
 * | `applications` | center | 选中项的详情（launch / worktree / 外部实例），随导航选中而变 |
 * | `side` | right | 文件树 + 预览（导航里的「文件」） |
 * | `metrics` | bottom | 观测（两个 tab：指标 = VictoriaMetrics；调用链 = Jaeger） |
 *
 * 右侧只有一块：`definePage` 要求一个槽位一个区域，而「文件」与「观测」本来是两页 ——
 * 现在它们是**不同区域**（右 / 下），各自可收起，不争同一个槽位。
 *
 * 「观测」区域 id 仍叫 `metrics`（概念 id，持久化的 tab / 尺寸按它存）；title 叫「观测」——
 * 底下两个 tab：指标（MetricsPage）+ 调用链（TracesPage）。缺省展开：以前没人知道去哪看。
 */
const page: PageDef = definePage({
    type: "dev",
    title: "dev",
    center: area("applications", { slot: "center", title: "应用", size: "fr", min: 420, modes: ["tab"] }),
    sides: [
        area("side", { slot: "right", title: "文件", size: 420, min: 280, initial: "collapsed" }),
        area("metrics", { slot: "bottom", title: "观测", size: 260, min: 140, initial: "open" }),
    ],
});

/**
 * 区域按钮的固定清单（跨页共用一份，缺的置灰占位）。
 *
 * 只有一页时其实等价于模板顺序，但保留这个覆盖口：以后加第二页时，
 * 「切页按钮不跳」这条产品要求就是靠它（diy2 的任务页 3 块 / 项目页 2 块同理）。
 */
const AREA_SLOTS = [
    { id: "side", title: "文件" },
    { id: "metrics", title: "观测" },
] as const;

// ── 壳 ────────────────────────────────────────────────────────────────────────

export function Shell(props: { ctx: UiContext }) {
    const { ctx } = props;
    const [chrome, setChrome] = useChrome(localStorage);

    /**
     * 视图在这里建（不是模块顶层）：`ViewDef.render` 是零参函数，它需要的 `ctx` 得从闭包拿。
     * 放模块级就得搞一个可变的全局 ctx —— 那份可变状态在「同时开两个 dev」时是错的。
     */
    const views = useMemo<readonly ViewDef[]>(
        () => [
            defineView({
                id: "detail",
                title: "详情",
                placement: { dev: { area: "applications" } },
                render: () => <App ctx={ctx} />,
            }),
            defineView({
                id: "files",
                title: "文件",
                placement: { dev: { area: "side" } },
                render: () => <FilesViewPage ctx={ctx} onOpenWorktree={selectWorktree} />,
            }),
            defineView({
                id: "metrics",
                title: "指标",
                placement: { dev: { area: "metrics" } },
                render: () => <MetricsPage ctx={ctx} notify={notify} />,
            }),
            defineView({
                id: "traces",
                title: "调用链",
                placement: { dev: { area: "metrics" } },
                render: () => <TracesPage ctx={ctx} notify={notify} />,
            }),
            defineView({
                id: "activity",
                title: "运转",
                placement: { dev: { area: "metrics" } },
                render: () => <ActivityPage ctx={ctx} />,
            }),
            defineView({
                id: "analysis",
                title: "分析",
                placement: { dev: { area: "metrics" } },
                render: () => <AnalysisPage ctx={ctx} />,
            }),
        ],
        [ctx],
    );

    // 第三个参数是 storage（缺省 localStorage）—— workbench-shell 改签名后旧的第 3 个
    // 「视图装配器」实参已被删（dev 的视图全是静态的，没有运行时视图）
    const api = usePageWorkbench(page, views);

    // 选中态变了，标题栏中间那颗字要跟着变
    const selected = useStoreSlice(selectionStore, (s) => s);
    const title = useMemo(() => titleOf(selected), [selected]);

    const global = useMemo<WindowContribution[]>(() => [notificationsContribution(), shortcutsContribution(api)], [api]);

    return (
        <ShellFrame>
            <Workbench
                api={api}
                views={views}
                navRail={<NavRail ctx={ctx} />}
                global={global}
                chrome={chrome}
                onChromeChange={setChrome}
                title={title}
                areaSlots={AREA_SLOTS}
            />
        </ShellFrame>
    );
}

/** 标题栏中间那颗字：当前选中项的名字（壳不认识它，这里算好传进去） */
function titleOf(sel: ReturnType<typeof selectionStore.get>): string | null {
    if (sel === null) return "dev 启动器";
    if (sel.kind === "worktree") return sel.path.split("/").at(-1) ?? sel.path;
    if (sel.kind === "external") return `外部实例 · ${String(sel.pid)}`;
    return sel.worktree.split("/").at(-1) ?? sel.worktree;
}

/**
 * 导航：应用树（原 `Sidebar`）。它是**全局层** —— 不属于任何页，宽度与收起跨页共享。
 *
 * 宽度写死 300px：原来那套 `useSplitWidth` + `dev.splitWidth` 是「两栏布局」的产物，
 * 现在右栏是壳的区域（自己拖），导航再留一个拖拽条就是两个宽度真源。
 */
function NavRail(props: { ctx: UiContext }) {
    return (
        <div className="h-full w-[300px] shrink-0 overflow-hidden">
            <LaunchList ctx={props.ctx} />
        </div>
    );
}

// ── 标题栏上的全局按钮 ────────────────────────────────────────────────────────

/** 通知：点一下把攒的通知读一遍并清空（壳的标题栏不放浮层） */
function notificationsContribution(): WindowContribution {
    const count = notices.get().length;
    return {
        id: "notices",
        tools: [
            {
                id: "bell",
                label: count === 0 ? "通知" : `通知（${String(count)}）`,
                glyph: (
                    <span className="relative inline-flex items-center">
                        <Bell size={13} />
                        {count > 0 ? (
                            <span className="absolute -right-1 -top-1 rounded-full bg-primary px-[3px] text-[8px] leading-[10px] text-on-primary">
                                {count}
                            </span>
                        ) : null}
                    </span>
                ),
                onClick: () => {
                    const list = notices.get();
                    window.alert(
                        list.length === 0
                            ? "（没有通知）"
                            : list
                                  .map((n) => `${new Date(n.at).toLocaleTimeString("zh-CN", { hour12: false })}  ${n.text}`)
                                  .join("\n"),
                    );
                    clearNotices();
                },
            },
        ],
    };
}

/**
 * 快捷入口：文件 / 监控两颗（原来在页面 tab 里）。
 *
 * 用 `activity` 分组（区域按钮左边那组）—— 它们确实是「打开某块东西」，
 * 与「收起/展开区域」不是同一类动作。
 */
function shortcutsContribution(api: ReturnType<typeof usePageWorkbench>): WindowContribution {
    const toggle = (id: string) => () => {
        if (!api.isOpen(id)) api.toggleArea(id);
        else api.toggleArea(id);
    };
    return {
        id: "shortcuts",
        activity: [
            {
                id: "files",
                label: "文件",
                glyph: <FolderTree size={13} />,
                on: api.isOpen("side"),
                onClick: toggle("side"),
            },
            {
                id: "metrics",
                label: "观测",
                glyph: <Gauge size={13} />,
                on: api.isOpen("metrics"),
                onClick: toggle("metrics"),
            },
        ],
    };
}

// ── 通知条（toast）────────────────────────────────────────────────────────────

/**
 * 最近一条通知的一行提示。
 *
 * 原来 `main.tsx` 用一个模块级 `toastText` + 手写 `render()` 实现；现在通知在 store 里，
 * 这个组件订阅它 —— 不再需要「为了显示一条字重画整棵树」。
 */
export function Toast(): React.JSX.Element | null {
    const list = useStoreSlice(notices, (s) => s);
    const last = list.at(-1);
    const [shown, setShown] = useState<number | null>(null);
    const lastId = last?.id ?? null;

    useEffect(() => {
        if (lastId === null) return undefined;
        setShown(lastId);
        const timer = setTimeout(() => setShown(null), 4000);
        return () => clearTimeout(timer);
    }, [lastId]);

    if (last === undefined || shown !== last.id) return null;
    return (
        <div className="pointer-events-none fixed bottom-3 left-1/2 z-50 -translate-x-1/2 rounded-md border border-outline bg-surface px-3 py-1 text-[11px] shadow-lg">
            {last.text}
        </div>
    );
}
