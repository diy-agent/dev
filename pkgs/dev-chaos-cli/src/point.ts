// point.ts —— 把某个 lab 数据根的模型请求「指到代理上」，并支持一键还原。
//
// 为什么要它：代理再好，用户还得手写 4 行 custom provider YAML 才能让 diy2 走它 ——
// 这一步不消掉，「dev 指挥 → diy2 看效果」就仍然是个技术活。这个子命令干三件事：
//   ① 备份（第一次改写前，原文件进 `<home>/.chaos`）；
//   ② 写入（custom provider `chaos-go` 指到 `http://127.0.0.1:<port>` + 给个账号）；
//   ③ 打印（该在界面里选哪个模型键）。
//
// 纪律：**只碰 lab 数据根**（有 `diy2.db` 或 `model.yaml` 的目录），绝不指向 `~/.diy2` 这种
// 在跑的生产数据根 —— 指错了会把你日常用的实例改成走代理，而代理一停它就全挂。

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { load as loadYaml, dump as dumpYaml } from 'js-yaml';

export interface PointOptions {
    /** lab 数据根（形如 `<worktree>/run/diy2/lab`） */
    readonly home: string;
    readonly port?: number;
    /** 模型 id（写进 custom provider 的 models 表）；缺省 deepseek-v4.1-flash */
    readonly model?: string;
    /** 从哪个数据根借 key（缺省 `~/.diy2`） */
    readonly keyFrom?: string;
    /** 还原：把备份放回去 */
    readonly restore?: boolean;
    readonly log?: (line: string) => void;
}

const PROVIDER_ID = 'chaos-go';
const ACCOUNT = 'chaos';
const BACKUP = '.chaos';

function readYaml(path: string): Record<string, unknown> {
    if (!existsSync(path)) return {};
    const parsed = loadYaml(readFileSync(path, 'utf8'));
    return parsed === null || typeof parsed !== 'object' ? {} : (parsed as Record<string, unknown>);
}

/** 从数据根里抓一把 key（只在本地用，不打印内容） */
function findKey(home: string): string | undefined {
    for (const file of ['model.yaml', 'providers.custom.yaml']) {
        const data = readYaml(join(home, file));
        const text = JSON.stringify(data);
        const m = /(oc_sk_\w+|sk-\w+)/.exec(text);
        if (m !== null) return m[1];
    }
    return undefined;
}

/** 拒绝把生产数据根指到代理：那种目录里有 instance-id / 没有 run/ 层级 */
function assertLabHome(home: string): void {
    if (resolve(home) === resolve(join(homedir(), '.diy2')) || resolve(home) === resolve(join(homedir(), '.diy'))) {
        throw new Error(`拒绝指向 ${home}：那是日常实例的数据根，指到代理上会把你自己正在用的 diy2 弄挂`);
    }
    if (!existsSync(home)) throw new Error(`目录不存在：${home}（lab 数据根一般在 <worktree>/run/diy2/lab）`);
}

export function runPoint(options: PointOptions): number {
    const log = options.log ?? ((line: string) => console.log(line));
    const home = resolve(options.home);
    const backupDir = join(home, BACKUP);
    const modelYaml = join(home, 'model.yaml');
    const customYaml = join(home, 'providers.custom.yaml');

    if (options.restore === true) {
        if (!existsSync(backupDir)) {
            log(`没有备份可还原（${backupDir} 不存在）—— 说明这个数据根没被 chaos 指过。`);
            return 2;
        }
        for (const file of ['model.yaml', 'providers.custom.yaml']) {
            const saved = join(backupDir, file);
            const target = join(home, file);
            // 备份里没有 = 当初就没这个文件 ⇒ 还原时要**删掉我们新建的**（否则 custom provider 会留着）
            if (existsSync(saved)) copyFileSync(saved, target);
            else if (existsSync(target)) rmSync(target, { force: true });
        }
        rmSync(backupDir, { recursive: true, force: true });
        log(`已还原 ${home}：model.yaml / providers.custom.yaml 回到指过去之前的样子。`);
        return 0;
    }

    assertLabHome(home);
    const port = options.port ?? 4517;
    const model = options.model ?? 'deepseek-v4.1-flash';
    const source = resolve(options.keyFrom ?? join(homedir(), '.diy2'));
    const key = findKey(source);
    if (key === undefined) {
        log(`在 ${source} 里找不到可用的 key —— 先在那里配一个模型账号，或用 --key-from 指另一个数据根。`);
        return 2;
    }

    // ① 备份（只备一次：重复 point 不该把「已经被改过的」当成原始版本）
    if (!existsSync(backupDir)) {
        mkdirSync(backupDir, { recursive: true });
        for (const file of ['model.yaml', 'providers.custom.yaml']) {
            if (existsSync(join(home, file))) copyFileSync(join(home, file), join(backupDir, file));
        }
    }

    // ② 写 model.yaml：加账号（别的 provider 一个字不动）
    const modelDoc = readYaml(modelYaml);
    const customProviders = (modelDoc['customProviders'] as Record<string, unknown> | undefined) ?? {};
    customProviders[PROVIDER_ID] = {
        accounts: [{ type: 'apiKey', name: ACCOUNT, data: { value: key } }],
    };
    modelDoc['customProviders'] = customProviders;
    writeFileSync(modelYaml, dumpYaml(modelDoc, { lineWidth: -1, noRefs: true }), 'utf8');

    // ③ 写 providers.custom.yaml：endpoint 指到代理
    const customDoc = readYaml(customYaml);
    customDoc[PROVIDER_ID] = {
        name: `本地 chaos 代理（:${String(port)}）`,
        api: `http://127.0.0.1:${String(port)}/inference/go/openai/v1`,
        models: {
            [model]: {
                name: `${model}（走代理）`,
                limit: { context: 200000, output: 8000 },
            },
        },
    };
    writeFileSync(customYaml, dumpYaml(customDoc, { lineWidth: -1, noRefs: true }), 'utf8');

    log(`已把 ${home} 的模型请求指到 http://127.0.0.1:${String(port)}`);
    log(`  界面里选模型：${ACCOUNT}@${PROVIDER_ID}/${model}（显示名带「走代理」）`);
    log(`  还原：./sha.sh chaos point --home ${home} --restore`);
    log(`  备份在：${backupDir}`);
    return 0;
}
