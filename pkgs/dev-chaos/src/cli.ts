#!/usr/bin/env node
// cli.ts —— `./sha.sh chaos …` 的入口。
//
// 三个动作：
//   proxy   起代理：转发 + 注入 + 录制（把 lab 的 baseURL 指过来）
//   replay  按 case 重放（脱离网络，时序照原样）
//   ls      列出录到的 case（按分类）
//
// 不用 commander/clack 之类的库：只有三个子命令，手写 argv 更省（也少一个依赖要跟上主仓版本）。

import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { listCases, readCase, type ChaosCase } from './case';
import { runDemo } from './demo';
import { startChaosProxy } from './proxy';
import { startReplay } from './replay';
import { describeFaults, parseFaults } from './spec';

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
      --quiet                不打印每条请求

  replay <case.json|目录> [--port <n>] [--quiet]
      按 case 重放；给目录时把目录下全部 case 按顺序循环

  ls [--cases <dir>]
      列出录到的 case（按分类分组）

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

    if (command === 'demo') {
        return await runDemo({
            ...(argValue(rest, 'fault') === undefined ? {} : { fault: argValue(rest, 'fault')! }),
            ...(argValue(rest, 'port') === undefined ? {} : { port: Number(argValue(rest, 'port')) }),
        });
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
        process.stderr.write(`chaos 失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
        process.exit(1);
    });
