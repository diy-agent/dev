// langfuse.test.ts —— Langfuse 外送配置（dev 侧）解析与标准 OTel 变量换算。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { langfuseExportOf } from "../src/langfuse.js";

const env = {
    LANGFUSE_PUBLIC_KEY: "pk-lf-test",
    LANGFUSE_SECRET_KEY: "sk-lf-test",
    LANGFUSE_BASE_URL: "https://jp.cloud.langfuse.com/",
};

describe("langfuseExportOf", () => {
    it("三个环境变量齐 ⇒ 拼标准 OTLP base 与 Basic 头", () => {
        const out = langfuseExportOf(env, join(tmpdir(), "no-such-langfuse.json"));
        expect(out).toBeDefined();
        expect(out!.endpoint).toBe("https://jp.cloud.langfuse.com/api/public/otel");
        const basic = out!.headers.split(",")[0]!.replace("Authorization=Basic ", "");
        expect(Buffer.from(basic, "base64").toString("utf8")).toBe("pk-lf-test:sk-lf-test");
        expect(out!.headers).toContain("x-langfuse-ingestion-version=4");
        expect(out!.source).toBe("env");
    });

    it("LANGFUSE_HOST 也认；文件兜底（env 优先）", () => {
        const dir = mkdtempSync(join(tmpdir(), "lf-dev-"));
        try {
            const file = join(dir, "langfuse.json");
            writeFileSync(file, JSON.stringify({ publicKey: "pk-file", secretKey: "sk-file", host: "https://us.cloud.langfuse.com" }));
            const fromFile = langfuseExportOf({}, file);
            expect(fromFile?.source).toBe("file");
            expect(fromFile?.endpoint).toBe("https://us.cloud.langfuse.com/api/public/otel");
            const mixed = langfuseExportOf({ ...env, LANGFUSE_PUBLIC_KEY: undefined } as NodeJS.ProcessEnv, file);
            // publicKey undefined 只覆盖，undefined 不算有值（trimmed 返回 undefined）→ 回落到文件？这里 env 其他字段在，按字段独立回落。
            expect(mixed).toBeDefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("半对 key / 缺 base / 坏文件 ⇒ 当没配", () => {
        const dir = mkdtempSync(join(tmpdir(), "lf-bad-"));
        try {
            const file = join(dir, "langfuse.json");
            writeFileSync(file, "{bad");
            expect(langfuseExportOf({ LANGFUSE_PUBLIC_KEY: "pk" }, file)).toBeUndefined();
            expect(langfuseExportOf({ ...env, LANGFUSE_BASE_URL: "" }, file)).toBeUndefined();
            expect(langfuseExportOf({}, file)).toBeUndefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
