// demo.ts —— 一键把「注入 + 四时刻」跑一遍，给人看。
//
// 为什么要有它：光是「有工具」不等于「人能用」——要复现一次首包长尾，得同时准备
// 临时数据根、自定义 provider、代理、key，四步里任何一步错都变成「怎么没反应」。
// 这个子命令把四步压成一条命令，**跑出来的数就是产品代码量出来的**（不是另写一份探针）。
//
// 它跨仓读主仓的 `entity-runtime`：
//   · 只在 dev 工具里这么干（运行期动态 import，不做编译期依赖）；
//   · 找不到主仓就明说「这个演示需要 ../diy」，而不是给一个空结果。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { listCases } from '@diy-agent/dev-chaos-core';
import { startChaosProxy } from '@diy-agent/dev-chaos-core';
import { parseFaults, startControlClient, type FaultSpec } from '@diy-agent/dev-chaos-core';

export interface DemoOptions {
    readonly fault?: string;
    readonly port?: number;
    /** 主仓路径（缺省 `~/git/diy/diy`） */
    readonly diyHome?: string;
    readonly log?: (line: string) => void;
}

/** 从数据根的 model.yaml 里抓一把能用的 key（只用于本地演示，不打印） */
function findApiKey(home: string): string | undefined {
    for (const file of ['model.yaml', 'providers.custom.yaml']) {
        try {
            const text = readFileSync(join(home, file), 'utf8');
            const m = /value:\s*(oc_sk_\S+|sk-\S+)/.exec(text);
            if (m !== null) return m[1];
        } catch {
            /* 没有就换下一个 */
        }
    }
    return undefined;
}

export async function runDemo(options: DemoOptions = {}): Promise<number> {
    const log = options.log ?? ((line: string) => console.log(line));
    const port = options.port ?? 4517;
    const faults: FaultSpec[] = parseFaults(options.fault ?? 'headers-delay=3s');
    const diyRoot = options.diyHome ?? join(homedir(), 'git', 'diy', 'diy');
    const providersPath = join(diyRoot, 'pkgs.ts', 'agent', 'entity-runtime', 'src', 'providers.ts');

    const key = findApiKey(join(homedir(), '.diy2')) ?? findApiKey(join(homedir(), '.diy'));
    if (key === undefined) {
        log(`[demo] 找不到可用的 key（看了 ~/.diy2/model.yaml 与 ~/.diy/model.yaml）。先配一个模型账号再来。`);
        return 2;
    }

    const home = mkdtempSync(join(tmpdir(), 'chaos-demo-home-'));
    const cases = mkdtempSync(join(tmpdir(), 'chaos-demo-cases-'));
    writeFileSync(
        join(home, 'providers.custom.yaml'),
        `chaos-go:\n  name: 本地 chaos 代理\n  api: http://127.0.0.1:${String(port)}/inference/go/openai/v1\n  models:\n    deepseek-v4.1-flash:\n      name: deepseek-v4.1-flash（走代理）\n      limit:\n        context: 200000\n        output: 8000\n`,
        'utf8',
    );
    writeFileSync(
        join(home, 'model.yaml'),
        `customProviders:\n  chaos-go:\n    accounts:\n      - type: apiKey\n        name: demo\n        data:\n          value: ${key}\n`,
        'utf8',
    );

    // 刻意**不用启动参数**注入，而是走控制接口 —— 演示的就是「dev 侧指挥 → diy2 侧看效果」这条链
    const proxy = await startChaosProxy({
        port,
        upstream: 'https://opencode.ai',
        casesDir: cases,
        record: 'all',
        headers: { 'x-opencode-session': 'chaos-demo' },
        log: (line) => log(`  ${line}`),
    });
    const applied = await startControlClient(proxy.url).apply({ faults: options.fault ?? 'headers-delay=3s' });
    log(`\n[demo] 代理 ${proxy.url}｜控制面已 apply：${applied.description}｜上游 https://opencode.ai`);

    // 让产品代码认这个临时数据根（providers 每次调用读 process.env）
    process.env['DIY_MODEL_CONFIG'] = join(home, 'model.yaml');
    process.env['DIY_HOME'] = home;

    type Timing = {
        at: number;
        headersMs: number;
        firstChunkMs?: number;
        totalMs: number;
        bytes: number;
        outcome: string;
        status?: number;
        code?: string;
        url: string;
    };
    const timings: Timing[] = [];
    try {
        const mod = (await import(pathToFileURL(providersPath).href)) as {
            modelOf: (key: string, opts: { sessionId?: string; onTiming?: (t: Timing) => void }) => unknown;
        };
        const model = mod.modelOf('demo@chaos-go/deepseek-v4.1-flash', {
            sessionId: 'chaos-demo',
            onTiming: (timing) => timings.push(timing),
        }) as { doStream: (o: unknown) => Promise<{ stream: ReadableStream<unknown> }> };

        const started = Date.now();
        try {
            const { stream } = await model.doStream({
                prompt: [{ role: 'user', content: [{ type: 'text', text: '只回一个词：ok' }] }],
            });
            const reader = stream.getReader();
            let frames = 0;
            for (;;) {
                const { done } = await reader.read();
                if (done) break;
                frames += 1;
            }
            log(`[demo] 请求完成：${String(frames)} 帧 / 墙钟 ${String(Date.now() - started)}ms`);
        } catch (error) {
            log(`[demo] 请求失败（这本身也是要观察的东西）：${String((error as Error).message).slice(0, 100)}`);
        }
    } catch (error) {
        log(`[demo] 读不到主仓的产品代码：${providersPath}\n  ${String(error).slice(0, 200)}`);
    } finally {
        await proxy.close();
        rmSync(home, { recursive: true, force: true });
    }

    if (timings.length === 0) {
        log(
            `\n[demo] 没拿到时刻 —— 多半是主仓工作树还没更新到带 onTiming 的版本。\n` +
                `  跑一下：git -C ${diyRoot} pull --ff-only\n` +
                `  （读的是 ${providersPath}）`,
        );
    }
    log('\n[demo] 产品代码量出来的四个时刻：');
    for (const timing of timings) {
        log(
            `  请求发出 ${new Date(timing.at).toISOString().slice(11, 23)}  ` +
                `头 +${String(timing.headersMs)}ms  ` +
                `首块 ${timing.firstChunkMs === undefined ? '—' : `+${String(timing.firstChunkMs)}ms`}  ` +
                `末块 +${String(timing.totalMs)}ms  ` +
                `${String(timing.bytes)}B  ${timing.outcome}` +
                `${timing.code === undefined ? '' : ` (${timing.code})`}`,
        );
    }
    const recorded = listCases(cases);
    if (recorded.length > 0) {
        log(`\n[demo] 同时录下 ${String(recorded.length)} 条 case：`);
        for (const item of recorded) log(`  ${item.kind}/${item.name}`);
    }
    rmSync(cases, { recursive: true, force: true });
    return timings.length > 0 ? 0 : 1;
}
