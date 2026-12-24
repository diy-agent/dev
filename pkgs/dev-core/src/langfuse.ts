// langfuse.ts —— Langfuse 外送配置（dev 的职责；主 app 只认标准 OTEL_EXPORTER_OTLP_*）。
//
// 2026-12-24 用户：「外部服务 langfuse/bugsink 都去掉，这是 dev 的职责」。
// 主 app 不再读 langfuse.json / LANGFUSE_*；dev 启动器给 dev 实例拼标准 OTel 环境变量：
//   OTEL_EXPORTER_OTLP_ENDPOINT=<base>/api/public/otel
//   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <base64(pk:sk)>,x-langfuse-ingestion-version=4
//
// 凭证来源：环境变量优先（LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASE_URL|HOST），
// 其次 `<dev 设备目录>/langfuse.json`（~/.diy2/langfuse.json，形状同原主 app 那份）。
// 半对 key / 没 base / 文件坏了 ⇒ 当没配（不猜区域、不推 401）。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LangfuseExport {
    /** 标准 OTLP base（不含 `/v1/traces`；主 app 自己按信号补） */
    readonly endpoint: string;
    /** 标准 `OTEL_EXPORTER_OTLP_HEADERS` 的值 (`k=v,k2=v2`) */
    readonly headers: string;
    /** 人看的来源：`env` / `file` */
    readonly source: "env" | "file";
}

/** 缺省凭证文件（dev 设备目录；不进 `.diy`） */
export function defaultLangfuseFile(): string {
    return join(homedir(), ".diy2", "langfuse.json");
}

interface LangfuseCreds {
    publicKey: string;
    secretKey: string;
    base: string;
}

function trimmed(value: string | undefined): string | undefined {
    const text = value?.trim();
    return text === undefined || text === "" ? undefined : text;
}

function fileCredsOf(file: string): Partial<LangfuseCreds> {
    let raw: string;
    try {
        raw = readFileSync(file, "utf8");
    } catch {
        return {};
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null) return {};
        const record = parsed as Record<string, unknown>;
        return {
            publicKey: trimmed(typeof record["publicKey"] === "string" ? record["publicKey"] : undefined),
            secretKey: trimmed(typeof record["secretKey"] === "string" ? record["secretKey"] : undefined),
            base: trimmed(typeof record["host"] === "string" ? record["host"] : undefined),
        };
    } catch {
        return {};
    }
}

/**
 * 解析 Langfuse 外送配置；没配 / 配不全 → `undefined`。
 *
 * `file` 可注入（测试不碰用户目录）。
 */
export function langfuseExportOf(
    env: NodeJS.ProcessEnv = process.env,
    file: string = defaultLangfuseFile(),
): LangfuseExport | undefined {
    const fromFile = fileCredsOf(file);
    const publicKey = trimmed(env["LANGFUSE_PUBLIC_KEY"]) ?? fromFile.publicKey;
    const secretKey = trimmed(env["LANGFUSE_SECRET_KEY"]) ?? fromFile.secretKey;
    const baseRaw =
        trimmed(env["LANGFUSE_BASE_URL"]) ?? trimmed(env["LANGFUSE_HOST"]) ?? fromFile.base;
    if (publicKey === undefined || secretKey === undefined || baseRaw === undefined) return undefined;
    const base = baseRaw.replace(/\/+$/, "");
    const auth = Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64");
    return {
        endpoint: `${base}/api/public/otel`,
        headers: `Authorization=Basic ${auth},x-langfuse-ingestion-version=4`,
        source:
            trimmed(env["LANGFUSE_PUBLIC_KEY"]) !== undefined ||
            trimmed(env["LANGFUSE_SECRET_KEY"]) !== undefined ||
            trimmed(env["LANGFUSE_BASE_URL"]) !== undefined ||
            trimmed(env["LANGFUSE_HOST"]) !== undefined
                ? "env"
                : "file",
    };
}
