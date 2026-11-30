// ui.ts —— 指挥面板的 HTML（由代理自己在 `GET /__chaos/ui` 上服务）。
//
// 两块内容：
//   ① **测试用例**（`cases.ts`）：一条用例 = 故障 + 目标页面 + 观察步骤。点「打开并注入」
//      就 apply + 打开对应页面 —— 人不用先记住"我该敲哪个剧本、然后去哪个页面看"。
//   ② **手动注入**：临时试一个新剧本（改参数、点一下即生效）。
//
// 为什么先做「代理自带的页面」而不是 dev 启动器里的插件页：启动器是 Electron，加一页要走
// workbench 的页面贡献 + 构建，改一次看一次要重启；而这个面板只跟 apply/off/state 三个端点说话，
// 放哪儿都一样 —— 形状定了再搬进启动器（或搬进 diy2 的插件宿主）不会白干。
//
// 不引任何前端框架：一个 HTML + 原生 JS，加载即用，没有构建步骤。

export function uiHtml(): string {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>chaos · 指挥面板</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.55 -apple-system, "PingFang SC", system-ui, sans-serif;
         background: #111; color: #e8e8e8; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 20px; border-bottom: 1px solid #2a2a2a;
           position: sticky; top: 0; background: #111; z-index: 5; flex-wrap: wrap; }
  header h1 { font-size: 15px; margin: 0; font-weight: 600; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #555; }
  .dot.on { background: #ffb454; box-shadow: 0 0 8px #ffb45488; }
  .muted { color: #8a8a8a; }
  input[type=text], input[type=number] { font: inherit; padding: 5px 8px; border-radius: 6px; border: 1px solid #333;
                       background: #141414; color: #e8e8e8; }
  main { display: grid; grid-template-columns: minmax(420px, 1.25fr) minmax(320px, 1fr); gap: 18px; padding: 18px 20px 40px; }
  @media (max-width: 1000px) { main { grid-template-columns: 1fr; } }
  section { background: #181818; border: 1px solid #262626; border-radius: 10px; padding: 16px; }
  section h2 { font-size: 13px; margin: 0 0 10px; color: #9a9a9a; font-weight: 600; letter-spacing: .04em; }
  .case { border: 1px solid #262626; border-radius: 9px; padding: 12px; margin-bottom: 10px; background: #151515; }
  .case h3 { font-size: 14px; margin: 0 0 4px; }
  .case .intent { color: #9a9a9a; font-size: 12.5px; margin-bottom: 8px; }
  .case ol { margin: 6px 0 10px 18px; padding: 0; color: #cfcfcf; font-size: 12.5px; }
  .case li { margin: 2px 0; }
  .case .verify { font-size: 12px; color: #7f9f7f; background: #101810; border: 1px solid #1e2a1e;
                  border-radius: 6px; padding: 6px 8px; margin-bottom: 10px; }
  .case .foot { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .tag { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: #202020; border: 1px solid #333; color: #aaa; }
  button { font: inherit; padding: 7px 12px; border-radius: 8px; border: 1px solid #333; background: #202020;
           color: #e8e8e8; cursor: pointer; }
  button:hover { background: #262626; border-color: #444; }
  button.go { border-color: #3a6b52; background: #17301f; }
  button.go:hover { background: #1d3b27; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .grid button { text-align: left; }
  .grid button small { display: block; color: #8a8a8a; font-size: 11px; margin-top: 2px; }
  .row { display: flex; gap: 10px; align-items: center; margin-top: 12px; flex-wrap: wrap; }
  .now { font-size: 13px; padding: 10px 12px; border-radius: 8px; background: #141414; border: 1px solid #262626; }
  ul.triggers { list-style: none; margin: 8px 0 0; padding: 0; max-height: 260px; overflow: auto; }
  ul.triggers li { display: flex; justify-content: space-between; gap: 10px; padding: 6px 0;
                   border-bottom: 1px solid #222; font-size: 12px; }
  .hint { margin-top: 10px; font-size: 12px; color: #8a8a8a; line-height: 1.6; }
  code { background: #141414; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
</style>
</head>
<body>
<header>
  <span class="dot" id="dot"></span>
  <h1>chaos 指挥面板</h1>
  <span class="muted" id="addr"></span>
  <span class="muted" style="margin-left:auto">lab 地址</span>
  <input type="text" id="lab" style="width:260px" placeholder="http://127.0.0.1:59703" />
  <span class="muted" id="counts"></span>
</header>
<main>
  <div>
    <section>
      <h2>测试用例（点「打开并注入」= 装好故障 + 打开该页面）</h2>
      <div id="cases" class="muted">读取中…</div>
    </section>
    <section style="margin-top:18px">
      <h2>手动注入（临时试一个）</h2>
      <div class="grid" id="faults"></div>
      <div class="row">
        <label class="muted">只坏前 <input type="number" id="failFirst" min="0" placeholder="∞" style="width:70px" /> 个</label>
        <label class="muted">每 <input type="number" id="everyNth" min="1" placeholder="1" style="width:60px" /> 个坏一次</label>
        <button id="off">正常（停注入）</button>
      </div>
    </section>
  </div>
  <div>
    <section>
      <h2>当前生效</h2>
      <div class="now" id="now">读取中…</div>
      <h2 style="margin-top:16px">最近触发</h2>
      <ul class="triggers" id="triggers"><li class="muted">还没有触发</li></ul>
      <div class="hint">
        一次注入会自动失效（用例里带次数上限）。<br />
        更多：<code>./sha.sh chaos cases</code>（终端看清单）、<code>./sha.sh chaos state</code>。
      </div>
    </section>
  </div>
</main>
<script>
const FAULTS = [
  { label: '请求没送达', spec: 'epipe', note: 'EPIPE / ECONNRESET' },
  { label: '限流 429', spec: 'status=429', note: '上游说「你太快了」' },
  { label: '上游 500', spec: 'status=500', note: '服务端炸了' },
  { label: '空响应', spec: 'empty', note: '200 但没内容' },
  { label: '首包静默 20s', spec: 'headers-delay=20s', note: '测首包斩杀线' },
  { label: '流中断（5 帧）', spec: 'mid-stream-reset@5', note: '吐 5 帧后断连' },
  { label: '块间慢 800ms', spec: 'slow-chunks=800ms', note: '测流中 idle' },
];
const $ = (id) => document.getElementById(id);
let active = '';

const LAB_KEY = 'chaos.labBase';
$('lab').value = localStorage.getItem(LAB_KEY) || 'http://127.0.0.1:59703';
$('lab').onchange = () => localStorage.setItem(LAB_KEY, $('lab').value.trim());
const labBase = () => $('lab').value.trim().replace(/\\/$/, '');

function renderFaults() {
  const box = $('faults');
  box.innerHTML = '';
  for (const f of FAULTS) {
    const b = document.createElement('button');
    b.innerHTML = f.label + '<small>' + f.note + '</small>';
    b.dataset.spec = f.spec;
    b.onclick = () => act({ faults: f.spec });
    box.appendChild(b);
  }
}

async function act(input) {
  const res = await fetch('/__chaos/apply', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const data = await res.json();
  if (!res.ok) { alert('失败：' + JSON.stringify(data)); return null; }
  active = input.faults ?? '';
  void refresh();
  return data;
}

async function openCase(id, target) {
  const data = await act({ caseId: id });
  if (data === null) return;
  window.open(labBase() + (target || '/'), '_blank');
}

async function off() {
  await fetch('/__chaos/off', { method: 'POST' });
  active = '';
  void refresh();
}

function renderCases(cases) {
  const box = $('cases');
  box.className = '';
  box.innerHTML = '';
  for (const c of cases) {
    const card = document.createElement('div');
    card.className = 'case';
    const steps = (c.steps || []).map((s) => '<li>' + s + '</li>').join('');
    const budget = [
      c.injection.failFirst ? '只坏前 ' + c.injection.failFirst + ' 个' : '',
      c.injection.everyNth && c.injection.everyNth > 1 ? '每 ' + c.injection.everyNth + ' 个坏一次' : '',
      c.injection.maxHits ? '最多 ' + c.injection.maxHits + ' 次后自动停' : '',
    ].filter(Boolean).join(' · ');
    card.innerHTML =
      '<h3>' + c.title + '</h3>' +
      '<div class="intent">' + c.intent + '</div>' +
      '<ol>' + steps + '</ol>' +
      (c.verify ? '<div class="verify">验数据：' + c.verify + '</div>' : '') +
      '<div class="foot">' +
        '<button class="go">打开并注入</button>' +
        '<span class="tag">' + (c.injection.faults || '不注入') + '</span>' +
        (budget ? '<span class="tag">' + budget + '</span>' : '') +
        (c.target ? '<span class="tag">' + c.target + '</span>' : '') +
      '</div>';
    card.querySelector('button.go').onclick = () => void openCase(c.id, c.target);
    box.appendChild(card);
  }
}

function paint(state) {
  $('dot').classList.toggle('on', state.description && state.description !== '不注入（纯代理）');
  const left = state.chaos && state.chaos.maxHits
    ? '（剩 ' + Math.max(0, state.chaos.maxHits - (state.chaos.hits || 0)) + '/' + state.chaos.maxHits + ' 次）'
    : '';
  $('now').textContent = (state.description || '—') + left;
  $('counts').textContent = '请求 ' + state.requests + ' · 录制 ' + state.cases;
  const ul = $('triggers');
  ul.innerHTML = '';
  if (!state.triggers || state.triggers.length === 0) {
    ul.innerHTML = '<li class="muted">还没有触发</li>';
  } else {
    for (const t of state.triggers) {
      const li = document.createElement('li');
      li.innerHTML = '<span><b>' + t.fault + '</b> ' + (t.model || '') + '</span><span class="muted">' +
        new Date(t.at).toLocaleTimeString() + '</span>';
      ul.appendChild(li);
    }
  }
}

async function refresh() {
  try {
    const state = await (await fetch('/__chaos/state')).json();
    paint(state);
  } catch (e) {
    $('dot').classList.remove('on');
    $('now').textContent = '连不上代理：' + e;
  }
}

$('addr').textContent = location.origin;
$('off').onclick = () => void off();
renderFaults();
fetch('/__chaos/cases').then((r) => r.json()).then((d) => renderCases(d.cases || [])).catch((e) => { $('cases').textContent = '读不到用例：' + e; });
void refresh();
setInterval(refresh, 1500);
</script>
</body>
</html>`;
}
