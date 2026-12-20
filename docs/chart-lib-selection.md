# 图形库选型（u47）

> 结论（2026-12-19）：**新做的跨 app 分析视图用 `@observablehq/plot` 0.6.19**（与主仓 cost-monitor 同库同版本）；
> Perspective 保留给「透视」页；Recharts 只留 metrics 小卡片图。不引入 ECharts / uPlot / Vega-Lite。

## 判据

要做的交互是「时序图**圈选时间窗** → 剖面（散点 / 归因流向 / 构成）→ 行详情」：

1. 时序坐标轴要能把像素反算成时间（`svg.scale("x").invert(px)`）→ 才写得出「左右边可拖、窗内平移」的 brush；
2. 分析用的语法要现成：分箱、分位、MA/回归、堆叠、Pareto、facet（u34 的 8 个方法论视图全靠它）；
3. 图表元素要能接到我们自己的点选钻取（click → 维度 → onDrill）；
4. 体积和打包方式别和 dev 的 Electron / ESM 体系打架。

## 对比

| 候选 | 体积（node_modules） | 强项 | 对 dev 监控的弱项 | 结论 |
|---|---|---|---|---|
| Perspective + d3fc（现「运转」页） | ~29 MB（perspective 7.2 + viewer 8.6 + d3fc 12 + datagrid 1.1，含 inline wasm） | 自由 pivot / 过滤 / 分组 / 排序，列多了也不卡 | 图表交互只有 `perspective-click`：**没有圈选**、不能自定义 brush；图表样式靠主题 css 变量（曾因 `--d3fc-series` 缺失整页抛错）；方法论图（Pareto / 分位 / MA）得自己算完再灌表；WASM 启动重 | 保留「透视」模式，不用于分析视图 |
| Recharts 3（现 activity-views / metrics-charts） | 12 MB | React 声明式，常规线/柱/散点写得快 | 时间窗双向拖拽的 brush 要手搓且难和标度对齐；没有分析语法（分箱/回归/构成）；点选回传数据弱 | 只留 metrics 小卡片图；新分析视图不用 |
| **@observablehq/plot 0.6.19** | 1.8 MB（纯 JS，输出 SVG） | grammar 型分析元件现成（bin / regression / box / stack / rule / facet）；返回的 svg 挂 `scale`/`legend` 可反算像素 → 自写 brush；cost-monitor 已验证全套交互（`charts.tsx` 1015 行：TimeChart / Scatter / Flow / Composition） | 交互要自己写（React 封装薄：`useEffect` 挂 SVG）；无内置 tooltip | **采用**（新分析视图） |
| ECharts | 未装 | dataZoom / brush / tooltip 开箱全、canvas 快 | 命令式 option；主题和 shadcn / md 的 CSS 变量两套体系；体积大 | 不采用 |
| uPlot | 未装 | 十万级时序点最快、~50 KB | 只有 line/area：无散点、无堆叠、无流向 | 不采用 |
| Vega-Lite | 未装 | 声明式分析语法强 | vega runtime 数 MB；交互要写 signals，成本高 | 不采用 |

## 落地

- 依赖：`pkgs/dev-ui/package.json` 加 `"@observablehq/plot": "file:../../../diy/node_modules/@observablehq/plot"`
  （同 yaml / zod 的做法：走主仓同一份、版本锁 0.6.19，不各自再带一份 d3）。
- 冒烟：`pkgs/dev-ui/tests/plot.test.ts`（happy-dom 里能渲染 SVG；`svg.scale("x").invert(px)` 可用；
  注意 `barY` 的 x 是 band 标度、**没有 invert**，时序图用 dot/line）。
- u46 的视图按 cost-monitor 的套路写：`pkgs/dev-ui/src/analysis.tsx`，挂载与 brush 参照
  `pkgs.ts/ui/cost-monitor/src/charts.tsx`（参考实现，不复制它的行级逻辑）。
- 不动：`activity.tsx`（Perspective 透视 + 钻取面板）、`metrics-charts.tsx`（Recharts）。
  activity-views 的 8 个方法论视图后续如要迁移到 Plot，单独立条，不并进本批。
