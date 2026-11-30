# @diy-agent/dev-chaos — 故障注入 / 录制 / 回放代理

**开发工具，不进产品。** 把模型网关换成可控的一跳，用来复现「低频高损、修完就再也撞不到」的故障
（EPIPE、首包 96s 长尾、流到一半断）。产品那边**一行代码都不用改** —— 它只认 `model.yaml` 里的 baseURL。

## 两条路：用例 or 手动

- **测试用例**（推荐）：`./sha.sh chaos ui` → 面板左边是 7 条用例（基线 / EPIPE / 首包静默 /
  块间慢 / 流中断 / 429 / 空响应），每条写明「注入什么 + 该看到什么 + 去哪儿验数据」。
  点「打开并注入」= 装好故障 + 打开目标页面，两边一起就位。
  终端里看清单：`./sha.sh chaos cases`。
- **手动**：面板右边的按钮 / `./sha.sh chaos apply <剧本>`。

## 用法

```bash
# ① 起代理：造「请求没送达」，只对前 1 个请求注入（这样能验「重试救回来了」）
./sha.sh chaos proxy --fault epipe --fail-first 1

# ② 把 lab 数据根的 baseURL 指过来（改配置，不改代码）：
#    <worktree>/run/diy2/lab/model.yaml 或 providers.custom.yaml 里的 api/baseURL
#      → http://127.0.0.1:4517/inference/go/openai/v1

# ③ 起 lab，在界面上看：应出现「请求没能送达…第 1/2 次」的 notice，然后正常收尾
./sha.sh chaos ls                       # 看录到了哪些 case（按分类分组）
./sha.sh chaos replay build/chaos/cases # 脱离网络，按原时序重放同一批
```

三种剧本：`epipe` / `headers-delay=120s` / `mid-stream-reset@5`（逗号可并列）。

## 从产品 case 重放（线上撞到的那一轮）

产品在失败时会自己留一份 case（`<home>/cases/<code>/<turnId>.json`：失败事实 + 四时刻 + 响应开头
≤16KB）。这份东西**不需要重新联网**就能演一遍：

```bash
# ① 把产品留的 case 转成能重放的（文件或整个目录；有损的地方每条都会打印出来）
./sha.sh chaos import <lab 数据根>/cases
#    ✓ status/gateway_429_turn-mx3gpyca → build/chaos/cases/status/…json
#      · 帧边界已丢（产品把字节解成一段文本）：整块 70 字节当一帧吐出

# ② 放（默认 4517，被代理占着就换一个）
./sha.sh chaos replay build/chaos/cases --port 4518

# ③ 让 lab 走它：把 providers.custom.yaml 的 api 指到 127.0.0.1:4518，重启 lab；
#    再在界面里发一句话 —— 应看到与线上同一档的失败（同一个 code、同样的可重试结论）
```

**哪些会失真**（转换时逐条打印）：

- **帧边界丢了**：产品把字节解码成一段文本才留，所以只能整块当一帧吐出去。
  「首包 96s / 吐 5 块断流」这种**按帧**的时序，产品侧留档是从头一帧一起收到的 —— 想精确重演，
  仍然要走代理现场录（`chaos proxy --record all`）。
- **只有开头一截**（16KB）：后面本来还有多少，只有 case 里的 `bytes` 这个数字能证明。
- **请求体没有**：产品刻意不存（那是会话数据）。重放只回响应，不看请求。

## 为什么是代理

- 回放要能在**真实链路**（provider → agent → session → RPC → UI）上重演，跨进程喂不进去字节；
  而这一跳刚好是产品与上游之间的唯一缝隙。
- 录制只能在这里做：产品的 `traffic` 只记请求体 + ttfb，**响应帧原文没留**（见 `src/case.ts` 的注释）。
- 放产品里就要跟着产品发布、跟着产品演进；放 dev 仓就是「想用就起，不想用就停」。

## case 文件

`<cases>/<kind>/<name>.json`，`kind` 与产品侧 `run.failed` 的结构化事实同名：
`transport` / `stall-first` / `stall-stream` / `overflow` / `status` / `empty` / `ok`。
请求只存摘要（模型 / 条数 / 字节数），响应存**帧原文 + 相对时刻** —— 时序是回放的关键。

## 注意

- 只在**本地 lab / 测试**用；代理本身没有鉴权，别往公网开。
- `--record failures`（缺省）只留注入或失败的轮次；`all` 才把正常的也留下（体积会涨）。
