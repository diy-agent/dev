// cases.ts —— 「测试用例」清单：一条用例 = 一个故障 + 目标页面 + 观察步骤。
//
// 为什么要它：故障注入器本身只是零件。真正难的是「我知道要测什么、该看哪里」——
// 每次现敲 `chaos apply epipe` 再回 lab 里猜效果，等于把知识留在人的脑子里。
// 一条用例把这三件事钉在一起：
//   · **注入什么**（剧本 + 次数预算，含自动失效，防止忘了关）
//   · **去哪儿看**（目标页面：任务 / 配置 / 对话 …）
//   · **该看到什么**（三步观察向导：出现什么、不该出现什么、去哪儿验数据）
//
// 用例是数据不是代码：面板按它渲染，CLI 直接打印；将来要进自动测试也只读这份。

/** 一条用例里的注入：与 `chaos apply` 的入参同形（`faults` 是逗号分隔的剧本） */
export interface CaseInjection {
    readonly faults: string;
    readonly failFirst?: number;
    readonly everyNth?: number;
    /** 命中多少次后自动失效（缺省 1：这类用例大多只需要「坏一次」看反应） */
    readonly maxHits?: number;
}

export interface TestCase {
    readonly id: string;
    readonly title: string;
    /** 一句话：这条用例要证明什么 */
    readonly intent: string;
    readonly injection: CaseInjection;
    /** 目标页面路径（拼在 lab 地址后面）；缺省 `/` */
    readonly target?: string;
    /** 观察向导：按顺序做，每步一句话说「该看到什么」 */
    readonly steps: readonly string[];
    /** 需要看落盘数据的用例，给出查什么 */
    readonly verify?: string;
}

/**
 * 清单顺序 = 面板上的顺序：**先基线后异常**（先确认"不注入时是好的"，再一个变量一个变量加）。
 * 每条用例都带 `maxHits`，跑完自动失效 —— 没人会记得回来点「停」。
 */
export const TEST_CASES: readonly TestCase[] = [
    {
        id: 'baseline',
        title: '基线：不注入',
        intent: '确认这条链路本身是通的（inject 前先量一次，不然分不清是产品坏还是注入生效）',
        injection: { faults: '', failFirst: 0 },
        steps: ['发一句话', '应正常收到回复，页脚有「完成 · Ns · X tokens」', '代理日志里应看到 `pass → HTTP 200`'],
    },
    {
        id: 'transport-epipe',
        title: '请求没送达（第 1 次）',
        intent: '传输失败能不能自愈：第一次写请求体就断，第二轮请求应把这一轮救回来',
        injection: { faults: 'epipe', failFirst: 1 },
        steps: [
            '发一句话',
            '时间线应出现一条「请求没能送达…已重新发起（第 1/2 次）」',
            '**不应**出现红色错误条目；这一轮应收尾为「完成」',
        ],
        verify: 'grep "LLM 请求四时刻" <lab>/log/app/*.log —— 应看到两行（第一次 outcome=error/code=EPIPE）',
    },
    {
        id: 'stall-first',
        title: '首包静默 20s',
        intent: '首包之前的长静默不该被误判成「流中断」：进度档位应逐级变慢，300s 才真的判死',
        injection: { faults: 'headers-delay=20s', failFirst: 1 },
        steps: [
            '发一句话后**别动**，盯着进度条',
            '约 100s 应进「慢」档、200s 进「停滞」档（首包斩杀线 300s）',
            '20s 静默过去后应正常开始吐字（因为只坏第一次）',
        ],
        verify: '四时刻日志里 headersMs ≈ 20000（不是 0，也不是 300000）',
    },
    {
        id: 'stream-slow',
        title: '块间慢 800ms',
        intent: '流中的静默与「首包静默」是两回事：它该被判得更快（idle 60s），但不该在 800ms 就报错',
        injection: { faults: 'slow-chunks=800ms', failFirst: 1, maxHits: 2 },
        steps: ['发一句话', '文字应一段一段地慢慢出现（不是一次性出来）', '全程**不报错**，收尾正常'],
        verify: '四时刻里 totalMs − firstChunkMs 应明显变大（帧数 × 800ms 量级）',
    },
    {
        id: 'stream-reset',
        title: '流中断（吐 5 帧）',
        intent: '流到一半断掉：已吐的字要保留，收尾要说清楚「这一轮断了」而不是当成正常完成',
        injection: { faults: 'mid-stream-reset@5', failFirst: 1 },
        steps: ['发一句话', '应看到几段文字后突然停住', '收尾应给「失联 / 中断」类结论，而不是「完成」'],
    },
    {
        id: 'rate-limit',
        title: '网关限流 429',
        intent: '429 不是可自愈的传输失败：不该盲目重试，话术要表意（限流，稍后重试）',
        injection: { faults: 'status=429', maxHits: 1 },
        steps: ['发一句话', '应出现「模型网关限流（429），稍后重试」', '本轮失败，且**不应**看到重试 notice'],
    },
    {
        id: 'empty-response',
        title: '空响应（200 但没内容）',
        intent: '上游说成功却一个字节没有：不能当成「模型说了空话」混过去',
        injection: { faults: 'empty', failFirst: 1 },
        steps: ['发一句话', '这一轮应落成失败/未知收尾，而不是「完成」', '界面不该出现空白气泡当正常回复'],
    },
];

export function findCase(id: string): TestCase | undefined {
    return TEST_CASES.find((item) => item.id === id);
}
