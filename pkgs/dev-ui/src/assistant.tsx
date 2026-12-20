// assistant.tsx — dev 的悬浮 bot 助手（web 形态）：右下角按钮 + 有界聊天面板。
//
// 数据链路：AgentProvider（@diy-agent/agent-ui）→ AgentClient（dev-agent 的 RPC 客户端）
// → /rpc 上的 `diy.dev.agent`；渲染与 agent-demo / diy2 共用 @diy-agent/agent-ui-shadcn 的 chat-view。
// 本文件只做两件 dev 自己的事：悬浮壳（按钮 + 面板）与最小 ports（Markdown / 头像 / 附件 / 状态行）。

import { useMemo, useState } from "react";
import { Bot } from "lucide-react";

import type { AgentClient } from "@diy-agent/agent-client";
import { AgentProvider, useAgent, useAgentContext } from "@diy-agent/agent-ui";
import {
    BotAvatar as ShadcnBotAvatar,
    ChatViewMarkdown,
    ChatViewProvider,
    ChatViewSurface,
    LiveStatusLine as SharedLiveStatusLine,
    MessageAttachments as ShadcnMessageAttachments,
    agentSnapshotToTimeline,
    useComposerAttachments,
    type ChatViewPorts,
} from "@diy-agent/agent-ui-shadcn";

// 围栏渲染扩展（@diy-agent/a2ui）先不挂：它把 @a2ui/agent（Node 侧 fs/path）带进浏览器 bundle，
// 本轮悬浮助手先用共享 chat-view 的纯 Markdown 渲染（a2ui 围栏降级为代码块）。

const AUTHOR = { id: "dev-assistant", name: "dev 助手", color: "#6366f1", role: "bot" } as const;

type LiveStatusLineProps = React.ComponentProps<NonNullable<ChatViewPorts["LiveStatusLine"]>>;
function AssistantLiveStatusLine(props: LiveStatusLineProps): React.JSX.Element {
    const { conversation } = useAgentContext();
    const progress = conversation.progress;
    return <SharedLiveStatusLine {...props} {...(progress === undefined ? {} : { progress })} />;
}

const PORTS: ChatViewPorts = {
    LiveStatusLine: AssistantLiveStatusLine,
    Markdown: ({ text, onFenceAction }) => (
        <ChatViewMarkdown text={text} {...(onFenceAction === undefined ? {} : { onFenceAction })} />
    ),
    MessageAttachments: ({ refs, read, onOpenImage }) => (
        <ShadcnMessageAttachments
            {...(refs === undefined ? {} : { refs })}
            {...(read === undefined ? {} : { read })}
            {...(onOpenImage === undefined ? {} : { onOpenImage })}
        />
    ),
    BotAvatar: ({ author, size }) => (
        <ShadcnBotAvatar
            {...(author === undefined
                ? {}
                : { author: { id: author.id, name: author.name, color: author.color, role: author.role } })}
            {...(size === undefined ? {} : { size })}
        />
    ),
};

/** 面板内的聊天体（必须在 AgentProvider 内） */
function AssistantChat(): React.JSX.Element {
    const { items, running, streaming, liveTurn, skills } = useAgent();
    const context = useAgentContext();
    const [draftText, setDraftText] = useState("");
    const attachments = useComposerAttachments({ resetKey: context.threadId });

    const entries = useMemo(
        () =>
            agentSnapshotToTimeline(
                { items, running, ...(streaming === undefined ? {} : { streaming }) },
                { ...liveTurn, author: { ...AUTHOR } },
            ),
        [items, running, streaming, liveTurn],
    );

    const draft = useMemo(
        () => ({
            text: draftText,
            setText: setDraftText,
            clearIfMatches: (text: string) => {
                setDraftText((prev) => (prev === text || prev.trim() === text ? "" : prev));
            },
        }),
        [draftText],
    );

    return (
        <ChatViewProvider ports={PORTS}>
            <ChatViewSurface
                chatId={context.threadId}
                entries={entries}
                onStopBot={() => {
                    void context.stop();
                }}
                composer={{
                    running,
                    draft,
                    skills,
                    mentionCandidates: [],
                    attachments,
                    placeholder: "问点什么…（修改 dev 代码 / 查状态）",
                    send: (text, refs) => context.send(text, refs),
                    cancel: () => {
                        void context.stop();
                    },
                }}
            />
        </ChatViewProvider>
    );
}

/** 右下角悬浮入口：缺省收起，点开是 380×560 的有界面板 */
export function Assistant(props: { client: AgentClient }): React.JSX.Element {
    const { client } = props;
    const [open, setOpen] = useState(false);

    return (
        <div className="pointer-events-none fixed inset-0 z-40" data-dev-assistant-layer>
            {open ? (
                <div
                    className="pointer-events-auto absolute bottom-16 right-4 flex h-[min(560px,calc(100vh_-_80px))] w-[380px] flex-col overflow-hidden rounded-xl border border-outline bg-surface shadow-2xl"
                    data-dev-assistant-panel
                >
                    <div className="flex items-center justify-between border-b border-outline px-3 py-2">
                        <span className="text-xs font-medium">dev 助手（内存会话）</span>
                        <button
                            type="button"
                            className="rounded px-1.5 text-sm text-on-surface-variant hover:bg-surface-high"
                            aria-label="收起助手"
                            onClick={() => setOpen(false)}
                        >
                            ×
                        </button>
                    </div>
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                        <AgentProvider client={client} threadId="assistant" agentId="assistant">
                            <AssistantChat />
                        </AgentProvider>
                    </div>
                </div>
            ) : null}
            <button
                type="button"
                className="pointer-events-auto absolute bottom-4 right-4 flex h-11 w-11 items-center justify-center rounded-full bg-primary text-on-primary shadow-lg hover:brightness-110"
                aria-label="打开 dev 助手"
                title="dev 助手（内存会话）"
                data-dev-assistant-toggle
                onClick={() => setOpen((prev) => !prev)}
            >
                <Bot size={18} />
            </button>
        </div>
    );
}
