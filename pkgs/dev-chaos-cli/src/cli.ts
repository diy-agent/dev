#!/usr/bin/env node
// cli.ts —— `./sha.sh chaos …` 的入口。
//
// 三个动作：
//   proxy   起代理：转发 + 注入 + 录制（把 lab 的 baseURL 指过来）
//   replay  按 case 重放（脱离网络，时序照原样）
//   ls      列出录到的 case（按分类）
//
// 不用 commander/clack 之类的库：只有三个子命令，手写 argv 更省（也少一个依赖要跟上主仓版本）。

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
    isProductCase,
    listCases,
    productCaseToChaosCase,
    readCase,
    startControlClient,
    TEST_CASES,
    writeCase,
    type ChaosCase,
} from '@diy-agent/dev-chaos-core';
import { runDemo } from './demo';
import { runPoint } from './point';
import { startChaosProxy } from '@diy-agent/dev-chaos-core';
import { startReplay } from '@diy-agent/dev-chaos-core';
import { describeFaults, parseFaults } from '@diy-agent/dev-chaos-core';

const USAGE = `用法：./sha.sh chaos <命令> [选项]

命令：
  proxy    起注入代理（默认 127.0.0.1:4517）
      --upstream <url>       上游基址，缺省 https://opencode.ai
      --port <n>             监听端口，缺省 4517（0 = 随机）
      --fault <剧本>         逗号分隔：epipe / headers-delay=120s / mid-stream-reset@5
      --fail-first <n>       只对前 n 个请求注入（之后转发）—— 验「重试救回来了」用
      --cases <dir>          录制目录，缺省 <dev>/build/chaos/cases
      --record <mode>        failures（缺省）/ all / off
      --header <k:v>         转发时补的请求头（可重复；如 x-opencode-session=demo）
      （apply 还认 --fail-first <n> / --every-nth <n>）
      --quiet                不打印每条请求

  replay <case.json|目录> [--port <n>] [--quiet]
      按 case 重放；给目录时把目录下全部 case 按顺序循环

  import <产品 case 文件|目录> [--cases <dir>] [--dry-run]
      把产品侧留的失败（<home>/cases/<code>/*.json）转成能重放的 case
      （有损：帧边界已丢、只有开头一截 —— 每条都会打印降级说明）

  ls [--cases <dir>]
      列出录到的 case（按分类分组）

  cases                          打印测试用例清单（每条：故障 + 目标 + 观察步骤）
  ui      [--port <n>]           打印（并尝试打开）指挥面板地址

  apply   <剧本> [--port <n>]    运行时换剧本（不重启代理）—— dev UI 走的就是这条控制面
  off     [--port <n>]           停掉注入，继续纯转发
  state   [--port <n>]           当前生效 + 最近触发（UI 轮询这个）

  point --home <lab 数据根> [--port <n>] [--model <id>] [--restore]
      把这个 lab 的模型请求指到代理上（写 custom provider，先自动备份；--restore 还原）

  demo [--fault <剧本>] [--port <n>]
      一条命令跑完整套：造临时数据根 → 起代理 → 用**产品代码**打一发 → 打印四个时刻
      （不需要改 diy2 的任何配置；缺省注入 headers-delay=3s）

例：
  # 造「请求没送达」，让 diy2 的重试真的跑一次（第 1 个请求坏，之后正常）
  ./sha.sh chaos proxy --fault epipe --fail-first 1

  # 把 lab 数据根的 model.yaml 里 baseURL 指到 http://127.0.0.1:4517 后再起 lab
  # 然后：UI 上应出现「请求没能送达…第 1/2 次」并最终正常收尾

  # 造首包长尾（1 分钟）：观察 UI 的 stalled 档位与重试
  ./sha.sh chaos proxy --fault headers-delay=60s
`;

function argValue(argv: readonly string[], name: string): string | undefined {
    const index = argv.indexOf(`--${name}`);
    return index === -1 ? undefined : argv[index + 1];
}

function argFlag(argv: readonly string[], name: string): boolean {
    return argv.includes(`--${name}`);
}

function defaultCasesDir(): string {
    // 仓库根下的 build/（已被 .gitignore 覆盖）：录到的东西不随代码走
    return join(import.meta.dirname, '..', '..', '..', 'build', 'chaos', 'cases');
}

/** 递归收集目录下的 .json（产品 cases 是 `<root>/<code>/<turn>.json` 两层） */
function collectJson(input: string): string[] {
    const path = resolve(input);
    let entries;
    try {
        entries = readdirSync(path, { withFileTypes: true });
    } catch {
        return [path];
    }
    const out: string[] = [];
    for (const entry of entries) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) out.push(...collectJson(child));
        else if (entry.name.endsWith('.json')) out.push(child);
    }
    return out.sort();
}

/** 展开 `replay` 的入参：一条文件或一个目录（目录下所有 kind 子目录里的 case） */
function loadCases(input: string): ChaosCase[] {
    const path = resolve(input);
    try {
        readdirSync(path, { withFileTypes: true });
    } catch {
        return [readCase(path)];
    }
    return listCases(path).map((item) => readCase(item.path));
}

async function main(argv: readonly string[]): Promise<number> {
    const [command, ...rest] = argv;
    if (command === undefined || ['-h', '--help', 'help'].includes(command)) {
        process.stdout.write(USAGE);
        return 0;
    }

    if (command === 'cases') {
        for (const item of TEST_CASES) {
            process.stdout.write(`\n${item.id}  ${item.title}\n  ${item.intent}\n`);
            process.stdout.write(`  注入：${item.injection.faults || '不注入'}`);
            if (item.injection.failFirst !== undefined) process.stdout.write(`｜只坏前 ${item.injection.failFirst} 个`);
            if (item.injection.everyNth !== undefined) process.stdout.write(`｜每 ${item.injection.everyNth} 个坏一次`);
            process.stdout.write('\n');
            for (const step of item.steps) process.stdout.write(`  · ${step}\n`);
            if (item.verify !== undefined) process.stdout.write(`  验数据：${item.verify}\n`);
        }
        process.stdout.write('\n面板上点「打开并注入」即可：./sha.sh chaos ui\n');
        return 0;
    }

    if (command === 'ui') {
        const port = argValue(rest, 'port') ?? '4517';
        const url = `http://127.0.0.1:${port}/__chaos/ui`;
        process.stdout.write(`指挥面板：${url}\n`);
        if (!argFlag(rest, 'no-open')) {
            const { spawn } = await import('node:child_process');
            const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
            spawn(opener, [url], { stdio: 'ignore', detached: true }).unref();
        }
        return 0;
    }

    if (command === 'apply' || command === 'off' || command === 'state') {
        const port = argValue(rest, 'port') ?? '4517';
        const client = startControlClient(`http://127.0.0.1:${port}`);
        try {
            if (command === 'apply') {
                const spec = rest.find((item) => !item.startsWith('--') && !/^\d+$/.test(item));
                if (spec === undefined) {
                    process.stderr.write('apply：缺剧本（例：./sha.sh chaos apply status=429）\n');
                    return 2;
                }
                const next = await client.apply({
                    faults: spec,
                    ...(argValue(rest, 'failFirst') === undefined ? {} : { failFirst: Number(argValue(rest, 'fail-first')) }),
                    ...(argValue(rest, 'everyNth') === undefined ? {} : { everyNth: Number(argValue(rest, 'every-nth')) }),
                });
                process.stdout.write(`已生效：${next.description}\n`);
                return 0;
            }
            if (command === 'off') {
                const next = await client.off();
                process.stdout.write(`已停注入：${next.description}\n`);
                return 0;
            }
            const state = await client.state();
            process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
            return 0;
        } catch (error) {
            process.stderr.write(`连不上代理的指挥接口（127.0.0.1:${port}）：${String(error)}\n`);
            return 2;
        }
    }

    if (command === 'point') {
        const home = argValue(rest, 'home');
        if (home === undefined) {
            process.stderr.write('point：缺 --home（lab 数据根，形如 <worktree>/run/diy2/lab）\n');
            return 2;
        }
        return runPoint({
            home,
            ...(argValue(rest, 'port') === undefined ? {} : { port: Number(argValue(rest, 'port')) }),
            ...(argValue(rest, 'model') === undefined ? {} : { model: argValue(rest, 'model')! }),
            ...(argValue(rest, 'key-from') === undefined ? {} : { keyFrom: argValue(rest, 'key-from')! }),
            ...(argFlag(rest, 'restore') ? { restore: true } : {}),
        });
    }

    if (command === 'demo') {
        return await runDemo({
            ...(argValue(rest, 'fault') === undefined ? {} : { fault: argValue(rest, 'fault')! }),
            ...(argValue(rest, 'port') === undefined ? {} : { port: Number(argValue(rest, 'port')) }),
        });
    }

    if (command === 'import') {
        const input = rest.find((item) => !item.startsWith('--'));
        if (input === undefined) {
            process.stderr.write('import：缺产品 case 路径（文件或目录，形如 <home>/cases）\n');
            return 2;
        }
        const outDir = resolve(argValue(rest, 'cases') ?? defaultCasesDir());
        const dryRun = argFlag(rest, 'dry-run');
        const files = collectJson(input);
        let imported = 0;
        let skipped = 0;
        for (const [index, file] of files.entries()) {
            let raw: unknown;
            try {
                raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
            } catch {
                skipped += 1;
                process.stdout.write(`✗ ${file}：不是合法 JSON\n`);
                continue;
            }
            if (!isProductCase(raw)) {
                skipped += 1;
                process.stdout.write(`✗ ${file}：不像产品 case（没有 turnId / timing）\n`);
                continue;
            }
            const outcome = productCaseToChaosCase(raw, index);
            if (outcome.item === undefined) {
                skipped += 1;
                process.stdout.write(`✗ ${file}：${outcome.skipped ?? '转不了'}\n`);
                continue;
            }
            const item = outcome.item;
            imported += 1;
            const target = dryRun ? '(dry-run 不落盘)' : writeCase(outDir, item);
            process.stdout.write(`✓ ${item.kind}/${item.name}${dryRun ? '' : `  → ${target}`}\n`);
            for (const note of outcome.notes) process.stdout.write(`    · ${note}\n`);
        }
        process.stdout.write(
            `\n共 ${String(files.length)} 个文件：转成 ${String(imported)} 条，跳过 ${String(skipped)} 条` +
                `${dryRun ? '（dry-run）' : `（${outDir}）`}\n`,
        );
        if (imported > 0 && !dryRun) {
            process.stdout.write(`看重放：./sha.sh chaos replay ${outDir}\n`);
        }
        return imported > 0 || skipped === 0 ? 0 : 1;
    }

    if (command === 'ls') {
        const dir = resolve(argValue(rest, 'cases') ?? defaultCasesDir());
        const items = listCases(dir);
        if (items.length === 0) {
            process.stdout.write(`没有 case（${dir}）\n`);
            return 0;
        }
        let kind = '';
        for (const item of items) {
            if (item.kind !== kind) {
                kind = item.kind;
                process.stdout.write(`\n${kind}/\n`);
            }
            process.stdout.write(`  ${item.name}\n`);
        }
        process.stdout.write(`\n共 ${String(items.length)} 条（${dir}）｜重放：./sha.sh chaos replay ${dir}\n`);
        return 0;
    }

    if (command === 'replay') {
        const input = rest.find((item) => !item.startsWith('--') && !/^\d+$/.test(item));
        if (input === undefined) {
            process.stderr.write('replay：缺 case 路径（文件或目录）\n');
            return 2;
        }
        const cases = loadCases(input);
        if (cases.length === 0) {
            process.stderr.write('replay：没找到 case\n');
            return 2;
        }
        const running = await startReplay({
            port: Number(argValue(rest, 'port') ?? 4517),
            cases,
            ...(argFlag(rest, 'quiet') ? { log: () => undefined } : {}),
        });
        process.stdout.write(
            `\nreplay 就绪：${running.url}\n` +
                `  把 lab 数据根的 model.yaml 里 baseURL 指到它，再起 lab；Ctrl-C 结束。\n` +
                `  本次会循环放这 ${String(cases.length)} 条：${cases.map((item) => `${item.kind}/${item.name}`).join('、')}\n\n`,
        );
        await new Promise<void>((done) => {
            process.on('SIGINT', () => {
                void running.close().then(() => {
                    done();
                });
            });
        });
        return 0;
    }

    if (command === 'proxy') {
        const faults = parseFaults(argValue(rest, 'fault'));
        if (argValue(rest, 'fault') !== undefined && faults.length === 0) {
            process.stderr.write(`--fault "${argValue(rest, 'fault') ?? ''}" 认不出来（可用：epipe / headers-delay=120s / mid-stream-reset@5）\n`);
            return 2;
        }
        const failFirst = Number(argValue(rest, 'fail-first') ?? 0);
        const extraHeaders: Record<string, string> = {};
        for (let i = 0; i < rest.length; i += 1) {
            if (rest[i] !== '--header') continue;
            const pair = rest[i + 1] ?? '';
            const colon = pair.indexOf(':');
            if (colon > 0) extraHeaders[pair.slice(0, colon).trim()] = pair.slice(colon + 1).trim();
        }
        const run = await startChaosProxy({
            port: Number(argValue(rest, 'port') ?? 4517),
            upstream: argValue(rest, 'upstream') ?? 'https://opencode.ai',
            chaos: { faults, ...(failFirst > 0 ? { failFirst } : {}) },
            casesDir: resolve(argValue(rest, 'cases') ?? defaultCasesDir()),
            ...(Object.keys(extraHeaders).length === 0 ? {} : { headers: extraHeaders }),
            record: (argValue(rest, 'record') as 'failures' | 'all' | 'off' | undefined) ?? 'failures',
            ...(argFlag(rest, 'quiet') ? { log: () => undefined } : {}),
        });
        process.stdout.write(
            `\n注入：${describeFaults(faults, failFirst > 0 ? failFirst : undefined)}\n` +
                `  把 lab 数据根的 model.yaml 里 baseURL 指到 ${run.url}，再起 lab；Ctrl-C 结束。\n` +
                `  （产品代码一行没改：它只认 baseURL。）\n\n`,
        );
        await new Promise<void>((done) => {
            process.on('SIGINT', () => {
                const { requests, cases } = run.stats();
                process.stdout.write(`\n收尾：${String(requests)} 个请求、录到 ${String(cases)} 条 case\n`);
                void run.close().then(() => {
                    done();
                });
            });
        });
        return 0;
    }

    process.stderr.write(`未知命令：${command}\n\n${USAGE}`);
    return 2;
}

main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
        // 预期内的失败（比如「拒绝指向生产数据根」）只报一句话，不刷栈
        process.stderr.write(`chaos 失败：${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    });
