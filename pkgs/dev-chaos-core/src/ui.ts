// ui.ts —— 指挥面板的 HTML（由代理自己在一个端口上服务，`GET /__chaos/ui`）。
//
// 为什么先做「代理自带的页面」而不是 dev 启动器里的插件页：
//   · 启动器是 Electron 应用，加一页要走 workbench 的页面贡献 + 构建，改一次看一次要重启；
//   · 这个面板只需要跟代理的**控制面**说话（apply / off / state 三个端点），
//     放哪儿都一样 —— 先做成一个页面，等形状定了再搬进启动器也不会白干。
//
// 不引任何前端框架：一个 HTML + 几十行原生 JS，加载即用，没有构建步骤。

export function uiHtml(): string {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>chaos · 指挥面板</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.5 -apple-system, "PingFang SC", system-ui, sans-serif;
         background: #111; color: #e8e8e8; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 20px; border-bottom: 1px solid #2a2a2a; }
  header h1 { font-size: 15px; margin: 0; font-weight: 600; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #555; }
  .dot.on { background: #3ecf8e; box-shadow: 0 0 8px #3ecf8e88; }
  .muted { color: #8a8a8a; }
  main { display: grid; grid-template-columns: minmax(320px, 1fr) minmax(320px, 1fr); gap: 20px; padding: 20px; }
  @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
  section { background: #181818; border: 1px solid #262626; border-radius: 10px; padding: 16px; }
  section h2 { font-size: 13px; margin: 0 0 12px; color: #9a9a9a; font-weight: 600; letter-spacing: .04em; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  button { font: inherit; padding: 9px 12px; border-radius: 8px; border: 1px solid #333; background: #202020;
           color: #e8e8e8; cursor: pointer; text-align: left; }
  button:hover { background: #262626; border-color: #444; }
  button.active { border-color: #3ecf8e; box-shadow: inset 0 0 0 1px #3ecf8e55; }
  button small { display: block; color: #8a8a8a; font-size: 11px; margin-top: 2px; }
  button.danger { border-color: #7a3030; }
  .row { display: flex; gap: 12px; align-items: center; margin-top: 12px; flex-wrap: wrap; }
  input[type=number] { width: 76px; font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid #333;
                       background: #141414; color: #e8e8e8; }
  .now { font-size: 13px; padding: 10px 12px; border-radius: 8px; background: #141414; border: 1px solid #262626; }
  .now b { color: #ffd479; font-weight: 600; }
  ul { list-style: none; margin: 10px 0 0; padding: 0; max-height: 320px; overflow: auto; }
  li { display: flex; justify-content: space-between; gap: 10px; padding: 6px 0; border-bottom: 1px solid #222; font-size: 12px; }
  code { background: #141414; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  .hint { margin-top: 10px; font-size: 12px; color: #8a8a8a; line-height: 1.6; }
</style>
</head>
<body>
<header>
  <span class="dot" id="dot"></span>
  <h1>chaos 指挥面板</h1>
  <span class="muted" id="addr"></span>
  <span class="muted" style="margin-left:auto" id="counts"></span>
</header>
<main>
  <section>
    <h2>选一个故障（点一下立刻生效，不用重启）</h2>
    <div class="grid" id="faults"></div>
    <div class="row">
      <label class="muted">只坏前 <input type="number" id="failFirst" min="0" placeholder="∞" /> 个请求</label>
      <label class="muted">每 <input type="number" id="everyNth" min="1" placeholder="1" /> 个坏一次</label>
    </div>
    <div class="hint">
      改完参数点一次故障按钮即可 apply（参数随请求带上）。<br />
      建议流程：<b>先把 diy2 走这个代理</b>（<code>./sha.sh chaos point --home &lt;lab 数据根&gt;</code>），
      再在 diy2 里发一句话 → 回到这里看「最近触发」。
    </div>
  </section>
  <section>
    <h2>当前生效</h2>
    <div class="now" id="now">读取中…</div>
    <h2 style="margin-top:18px">最近触发</h2>
    <ul id="triggers"><li class="muted">还没有触发</li></ul>
  </section>
</main>
<script>
const FAULTS = [
  { label: '正常（停注入）', spec: '', note: '纯转发，什么都不改', danger: true },
  { label: '请求没送达', spec: 'epipe', note: 'EPIPE / ECONNRESET，测传输重试' },
  { label: '限流 429', spec: 'status=429', note: '上游说「你太快了」' },
  { label: '上游 500', spec: 'status=500', note: '网关/服务端炸了' },
  { label: '空响应', spec: 'empty', note: '200 但一个字节没有' },
  { label: '首包静默 20s', spec: 'headers-delay=20s', note: '测首包斩杀线与进度档' },
  { label: '流中断（5 帧）', spec: 'mid-stream-reset@5', note: '吐 5 块后断连' },
  { label: '块间慢 800ms', spec: 'slow-chunks=800ms', note: '测流中 idle 判死' },
];
const $ = (id) => document.getElementById(id);
let active = '';

function renderFaults() {
  const box = $('faults');
  box.innerHTML = '';
  for (const f of FAULTS) {
    const b = document.createElement('button');
    b.innerHTML = f.label + '<small>' + f.note + '</small>';
    if (f.danger) b.classList.add('danger');
    b.dataset.spec = f.spec;
    b.onclick = () => act(b.dataset.spec);
    box.appendChild(b);
  }
}

async function act(spec) {
  const body = spec === ''
    ? null
    : JSON.stringify({
        faults: spec,
        ...($('failFirst').value === '' ? {} : { failFirst: Number($('failFirst').value) }),
        ...($('everyNth').value === '' ? {} : { everyNth: Number($('everyNth').value) }),
      });
  const url = spec === '' ? '/__chaos/off' : '/__chaos/apply';
  const res = await fetch(url, body === null ? { method: 'POST' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const data = await res.json();
  if (!res.ok) { alert('失败：' + JSON.stringify(data)); return; }
  active = spec;
  paint(data);
  void refresh();
}

function paint(state) {
  $('dot').classList.toggle('on', state.description && state.description !== '不注入（纯代理）');
  $('now').textContent = state.description || '—';
  $('counts').textContent = '模型请求 ' + state.requests + ' · 录制 ' + state.cases;
  const ul = $('triggers');
  ul.innerHTML = '';
  if (!state.triggers || state.triggers.length === 0) {
    ul.innerHTML = '<li class="muted">还没有触发</li>';
  } else {
    for (const t of state.triggers) {
      const li = document.createElement('li');
      const at = new Date(t.at).toLocaleTimeString();
      li.innerHTML = '<span><b>' + t.fault + '</b> ' + (t.model || '') + '</span><span class="muted">' + at + '</span>';
      ul.appendChild(li);
    }
  }
  for (const b of document.querySelectorAll('#faults button')) {
    b.classList.toggle('active', b.dataset.spec === active);
  }
}

async function refresh() {
  try {
    const res = await fetch('/__chaos/state');
    const state = await res.json();
    if (active === '') active = (state.chaos && state.chaos.faults && state.chaos.faults.length > 0) ? '' : '';
    paint(state);
  } catch (e) {
    $('dot').classList.remove('on');
    $('now').textContent = '连不上代理：' + e;
  }
}

$('addr').textContent = location.origin;
renderFaults();
void refresh();
setInterval(refresh, 1500);
</script>
</body>
</html>`;
}
