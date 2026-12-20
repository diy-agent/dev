// assistant.tsx — dev 的悬浮 bot 助手（web 形态）：右下角按钮 + 有界聊天面板。
//
// 数据链路：AgentProvider（@diy-agent/agent-ui）→ AgentClient（dev-agent 的 RPC 客户端）
// → /rpc 上的 `diy.dev.agent`；渲染与 agent-demo / diy2 共用 @diy-agent/agent-ui-shadcn 的 chat-view。
// 能力对齐 agent-demo：压缩（CompactPanel）、选模型 / 推理强度（ModelConfigChip）、
// 执行步骤明细（AgentTracePanel）、技能（SkillList）、结构化上下文与花费（context.vars.cost）。

import { useMemo, useState } from "react";
import { Bot } from "lucide-react";

import type { AgentClient } from "@diy-agent/agent-client";
import { AgentProvider, useAgent, useAgentContext } from "@diy-agent/agent-ui";
import {
    AgentTracePanel,
    BotAvatar as ShadcnBotAvatar,
    ChatViewMarkdown,
    ChatViewProvider,
    ChatViewSurface,
    CompactPanel,
    LiveStatusLine as SharedLiveStatusLine,
    MessageAttachments as ShadcnMessageAttachments,
    ModelConfigChip,
    SkillList,
    agentSnapshotToTimeline,
    useComposerAttachments,
    type ChatViewPorts,
    type ModelSelectOption,
} from "@diy-agent/agent-ui-shadcn";
import { Slider } from "@diy-agent/ui-shadcn";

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

function moneyText(cost: number): string {
    if (!Number.isFinite(cost) || cost < 0) return "—";
    if (cost === 0) return "$0";
    if (cost < 0.0001) return "<$0.0001";
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    if (cost < 1) return `$${cost.toFixed(3)}`;
    return `$${cost.toFixed(2)}`;
}

interface CostFacts {
    total?: number;
    last?: number;
}

/** 面板内容（必须在 AgentProvider 内）：头部 tab / 聊天面 / 明细面 / composer 能力 */
function AssistantBody(props: { onClose: () => void }): React.JSX.Element {
    const { items, running, streaming, liveTurn, contextUsage, model, models, skills, context, state, compact } =
        useAgent();
    const agentContext = useAgentContext();
    const [tab, setTab] = useState<"chat" | "detail">("chat");
    const [draftText, setDraftText] = useState("");
    const [compacting, setCompacting] = useState(false);
    const [compactError, setCompactError] = useState<string | undefined>(undefined);
    const [keepTurns, setKeepTurns] = useState(2);
    const [ctxTab, setCtxTab] = useState<"recall" | "summary" | "reset">("recall");
    const attachments = useComposerAttachments({ resetKey: agentContext.threadId });

    const entries = useMemo(
        () =>
            agentSnapshotToTimeline(
                { items, running, ...(streaming === undefined ? {} : { streaming }) },
                { ...liveTurn, author: { ...AUTHOR } },
            ),
        [items, running, streaming, liveTurn],
    );

    const costFacts = context?.vars?.["cost"] as CostFacts | undefined;
    const costTotal = typeof costFacts?.total === "number" ? costFacts.total : undefined;
    const costLive = typeof liveTurn?.cost === "number" ? liveTurn.cost : undefined;
    const lastCost = costLive ?? (typeof costFacts?.last === "number" ? costFacts.last : undefined);

    const selectOptions = useMemo<ModelSelectOption[]>(
        () =>
            models.map((option) => ({
                key: option.modelKey,
                providerId: option.provider,
                providerName: option.providerName ?? option.provider,
                account: option.account ?? "",
                modelId: option.model,
                modelName: option.label ?? option.model,
                enabled: true,
                ...(option.contextWindow === undefined ? {} : { contextWindow: option.contextWindow }),
            })),
        [models],
    );
    const currentModelKey = model?.modelKey ?? "";
    const selectedModel = models.find((option) => option.modelKey === currentModelKey) ?? models[0];
    const efforts = selectedModel?.efforts ?? [];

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

    const onRunCompact = async (): Promise<void> => {
        setCompacting(true);
        setCompactError(undefined);
        try {
            if (ctxTab === "reset") {
                await compact({ reset: true });
            } else {
                await compact({ keepTurns, ...(ctxTab === "summary" ? { summarize: true } : {}) });
            }
        } catch (error) {
            setCompactError(error instanceof Error ? error.message : String(error));
        } finally {
            setCompacting(false);
        }
    };

    const composerExtras = (
        <div className="flex flex-wrap items-center gap-1.5">
            {compactError !== undefined ? (
                <span className="text-xs text-destructive" data-compact-error>
                    压缩失败：{compactError}
                </span>
            ) : null}
            <CompactPanel
                variant="popover"
                side="up"
                rows={
                    contextUsage?.tokens === undefined
                        ? []
                        : [
                              {
                                  key: "default",
                                  tokens: contextUsage.tokens,
                                  ...(contextUsage.windowTokens === undefined
                                      ? {}
                                      : { windowTokens: contextUsage.windowTokens }),
                              },
                          ]
                }
                tabs={[
                    { id: "recall", label: "找回记忆" },
                    { id: "summary", label: "摘要" },
                    { id: "reset", label: "清零" },
                ]}
                tab={ctxTab}
                onTabChange={(value) =>
                    setCtxTab(value === "reset" ? "reset" : value === "summary" ? "summary" : "recall")
                }
                onRun={() => {
                    void onRunCompact();
                }}
                runLabel="运行"
                runDisabled={compacting}
                runTitle={
                    ctxTab !== "reset"
                        ? "按上面的设置压缩上下文"
                        : "彻底截断上下文：不摘要、不发自查指令、不叫醒 bot；下一轮从零开始"
                }
                busy={compacting}
            >
                {ctxTab !== "reset" ? (
                    <div className="mt-2 space-y-2 text-xs text-muted-foreground">
                        <div className="flex items-baseline justify-between">
                            <span>
                                保留 <span className="font-medium text-foreground tabular-nums">{keepTurns}</span> 轮
                            </span>
                            <span className="opacity-60">按轮次折叠更早消息</span>
                        </div>
                        <Slider
                            min={0}
                            max={10}
                            step={1}
                            value={keepTurns}
                            onValueChange={(value) => {
                                if (typeof value === "number") setKeepTurns(value);
                            }}
                            aria-label="压缩时保留最近几轮"
                        />
                    </div>
                ) : null}
            </CompactPanel>
            <ModelConfigChip
                modelValue={currentModelKey}
                modelLabel={selectedModel?.label ?? (currentModelKey || "未配置模型")}
                effort={model?.reasoningEffort ?? ""}
                efforts={efforts}
                options={selectOptions}
                onPickModel={(key) => {
                    void agentContext.setModel({ modelKey: key });
                }}
                onChangeEffort={(effort) => {
                    void agentContext.setModel({ reasoningEffort: effort });
                }}
                effortTitle="dev 助手"
                effortHint="dev 会话：模型与推理强度按线程保存在内存；「缺省」= 不指定，交给模型/服务商。"
            />
        </div>
    );

    const chat = (
        <ChatViewProvider ports={PORTS}>
            <ChatViewSurface
                chatId={agentContext.threadId}
                entries={entries}
                onStopBot={() => {
                    void agentContext.stop();
                }}
                composer={{
                    running,
                    extras: composerExtras,
                    draft,
                    skills,
                    mentionCandidates: [],
                    attachments,
                    placeholder: "问点什么…（修改 dev 代码 / 查状态）",
                    send: (text, refs) => agentContext.send(text, refs),
                    cancel: () => {
                        void agentContext.stop();
                    },
                }}
            />
        </ChatViewProvider>
    );

    const detail = (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-3 py-2 text-xs" data-dev-assistant-detail>
            <section className="flex flex-col gap-1">
                <h3 className="text-[11px] font-medium text-muted-foreground">花费（会话内累计）</h3>
                <div className="tabular-nums">
                    {costTotal === undefined && lastCost === undefined
                        ? "还没有花费"
                        : [
                              costTotal === undefined ? undefined : `累计 ${moneyText(costTotal)}`,
                              lastCost === undefined ? undefined : `最近一轮 ${moneyText(lastCost)}`,
                          ]
                              .filter((part): part is string => part !== undefined)
                              .join(" · ")}
                </div>
            </section>
            <section className="flex flex-col gap-1">
                <h3 className="text-[11px] font-medium text-muted-foreground">执行步骤明细</h3>
                <AgentTracePanel items={items} />
            </section>
            <section className="flex flex-col gap-1">
                <h3 className="text-[11px] font-medium text-muted-foreground">技能</h3>
                <SkillList skills={skills} />
            </section>
            <section className="flex flex-col gap-1">
                <h3 className="text-[11px] font-medium text-muted-foreground">结构化上下文</h3>
                <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-muted/40 p-2 text-[10px]">
                    {JSON.stringify(
                        { vars: context?.vars ?? {}, mounts: context?.mounts ?? {}, state: state ?? {} },
                        null,
                        2,
                    )}
                </pre>
            </section>
        </div>
    );

    return (
        <>
            <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
                <span className="text-xs font-medium">dev 助手</span>
                <span
                    className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums"
                    title="本轮与累计花费（模型配置有价目时才有）"
                    data-dev-assistant-cost
                >
                    {costLive !== undefined
                        ? `本轮 ${moneyText(costLive)}`
                        : costTotal !== undefined
                          ? `累计 ${moneyText(costTotal)}`
                          : "花费 —"}
                </span>
                <div className="ml-auto flex items-center gap-1">
                    <button
                        type="button"
                        className={`rounded px-1.5 py-0.5 text-[11px] ${
                            tab === "chat" ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60"
                        }`}
                        data-dev-assistant-tab="chat"
                        aria-pressed={tab === "chat"}
                        onClick={() => setTab("chat")}
                    >
                        对话
                    </button>
                    <button
                        type="button"
                        className={`rounded px-1.5 py-0.5 text-[11px] ${
                            tab === "detail" ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60"
                        }`}
                        data-dev-assistant-tab="detail"
                        aria-pressed={tab === "detail"}
                        onClick={() => setTab("detail")}
                    >
                        明细
                    </button>
                    <button
                        type="button"
                        className="rounded px-1.5 text-sm text-muted-foreground hover:bg-muted"
                        aria-label="收起助手"
                        onClick={props.onClose}
                    >
                        ×
                    </button>
                </div>
            </div>
            {tab === "chat" ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{chat}</div>
            ) : (
                detail
            )}
        </>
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
                    className="pointer-events-auto absolute bottom-16 right-4 flex h-[min(560px,calc(100vh_-_80px))] w-[380px] flex-col overflow-hidden rounded-xl border border-outline bg-background text-foreground shadow-2xl"
                    data-dev-assistant-panel
                >
                    <AgentProvider client={client} threadId="assistant" agentId="assistant">
                        <AssistantBody onClose={() => setOpen(false)} />
                    </AgentProvider>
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
