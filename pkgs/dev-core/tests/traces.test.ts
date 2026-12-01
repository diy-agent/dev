// traces.test.ts —— TracesManager 的纯函数部分（资产名 / 校验解析 / 配置生成）。
//
// 为什么不测真启停：那要下载 68MB 二进制并起进程，慢且吃网络；启停逻辑与
// MetricsManager 同构（那边已有实测覆盖），这里只钉「容易写错的字符串」——
// 资产名（版本号带不带 v）、sha256sum 的行格式、YAML 里的端口与路径。

import { describe, expect, it } from "vitest";

import {
    jaegerAssetName,
    jaegerChecksumOf,
    jaegerChecksumUrl,
    jaegerDownloadUrl,
    renderJaegerConfig,
    tracesRestartDelayMs,
} from "../src/traces.js";

describe("jaegerAssetName", () => {
    it("版本号在文件名里不带 v（tag 是 v2.23.0，文件是 jaeger-2.23.0-…）", () => {
        expect(jaegerAssetName("darwin", "x64", "v2.23.0")).toBe("jaeger-2.23.0-darwin-amd64.tar.gz");
        expect(jaegerAssetName("darwin", "arm64", "v2.23.0")).toBe("jaeger-2.23.0-darwin-arm64.tar.gz");
        expect(jaegerAssetName("linux", "x64", "v2.23.0")).toBe("jaeger-2.23.0-linux-amd64.tar.gz");
    });

    it("x64 → amd64（Node 的 arch 名与 Go 的构建名不同）", () => {
        expect(jaegerAssetName("linux", "x64")).toContain("-amd64");
    });

    it("不支持的平台 / 架构要报错，不许静默退化", () => {
        expect(() => jaegerAssetName("win32", "x64")).toThrow(/只支持/);
        expect(() => jaegerAssetName("darwin", "ia32")).toThrow(/只支持/);
    });

    it("下载地址与 checksum 地址同源（checksum = 资产名 + .sha256sum.txt）", () => {
        const asset = "jaeger-2.23.0-darwin-amd64.tar.gz";
        expect(jaegerDownloadUrl(asset)).toContain("/releases/download/v2.23.0/");
        expect(jaegerChecksumUrl(asset)).toBe(`${jaegerDownloadUrl(asset)}.sha256sum.txt`);
    });
});

describe("jaegerChecksumOf", () => {
    it("解析 sha256sum 的 `<hash> *<路径>` 行（Jaeger 实测格式），按文件名匹配", () => {
        const text = [
            "63e4c99c92dfb9b947be1d5bb07df11b86ef07d631c9c2b41b638698677d214a *jaeger-2.23.0-darwin-amd64/example-hotrod",
            "7041cde0ffcd1314cc85a6317abaaaf30993747cf84302a0b38078306b4b2130 *jaeger-2.23.0-darwin-amd64/jaeger",
        ].join("\n");
        expect(jaegerChecksumOf(text, "jaeger")).toBe(
            "7041cde0ffcd1314cc85a6317abaaaf30993747cf84302a0b38078306b4b2130",
        );
        // 不能把 example-hotrod 当成 jaeger
        expect(jaegerChecksumOf(text, "hotrod")).toBeNull();
        expect(jaegerChecksumOf(text, "missing")).toBeNull();
    });

    it("坏行 / 空文本 → null（不抛）", () => {
        expect(jaegerChecksumOf("", "jaeger")).toBeNull();
        expect(jaegerChecksumOf("garbage", "jaeger")).toBeNull();
    });
});

describe("renderJaegerConfig", () => {
    const yaml = renderJaegerConfig({
        uiPort: 16686,
        otlpGrpcPort: 4317,
        otlpHttpPort: 4318,
        adminPort: 14269,
        badgerDir: "/tmp/traces/data/badger",
    });

    it("OTLP 接收端与 UI / admin 端口都从入参来（只绑 127.0.0.1）", () => {
        expect(yaml).toContain("endpoint: 127.0.0.1:16686");
        expect(yaml).toContain("endpoint: 127.0.0.1:4317");
        expect(yaml).toContain("endpoint: 127.0.0.1:4318");
        expect(yaml).toContain("endpoint: 127.0.0.1:14269");
        expect(yaml).not.toContain("0.0.0.0");
    });

    it("badger 用 keys/values 两个子目录（Jaeger v2 的配置形状）", () => {
        expect(yaml).toContain('keys: "/tmp/traces/data/badger/keys"');
        expect(yaml).toContain('values: "/tmp/traces/data/badger/values"');
        expect(yaml).toContain("ephemeral: false");
    });

    it("Jaeger 自己的指标关掉（否则缺省抢 8888，被占就起不来）", () => {
        expect(yaml).toContain("metrics:\n      level: none");
        expect(yaml).not.toContain("port: 8888");
    });

    it("span 保留时长可覆盖（缺省 48h）", () => {
        expect(yaml).toContain("spans: 48h");
        expect(
            renderJaegerConfig({
                uiPort: 1,
                otlpGrpcPort: 2,
                otlpHttpPort: 3,
                adminPort: 4,
                badgerDir: "/x",
                ttl: "2h",
            }),
        ).toContain("spans: 2h");
    });
});

describe("tracesRestartDelayMs", () => {
    it("1s → 2s → 4s，封顶 60s", () => {
        expect(tracesRestartDelayMs(1)).toBe(1000);
        expect(tracesRestartDelayMs(2)).toBe(2000);
        expect(tracesRestartDelayMs(3)).toBe(4000);
        expect(tracesRestartDelayMs(99)).toBe(60_000);
    });
});
