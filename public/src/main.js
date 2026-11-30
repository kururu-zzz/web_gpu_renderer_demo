import { loadGeometry } from './geo/loader.js';
import { MESH_NAMES } from './geo/generators.js';
import { createWorld } from './scene/world.js';
import { CameraRig } from './scene/camera.js';
import { Renderer, FLAG, DEBUG_VIEWS, PASS_NAMES } from './render/renderer.js';

const $ = (id) => document.getElementById(id);

const QUALITY = [
  { name: 'Native', scale: 1 },
  { name: 'Quality', scale: 1 / 1.5 },
  { name: 'Balanced', scale: 1 / 1.72 },
  { name: 'Perf', scale: 1 / 2 },
  { name: 'Ultra', scale: 1 / 3 },
];

const TOGGLES = [
  ['TAA', 'TAA'], ['SSR', 'SSR'], ['AO', 'SSAO'], ['SHADOW', 'Shadows'], ['FOG', 'Volumetrics'], ['BLOOM', 'Bloom'],
  ['DOF', 'Depth of field'], ['MBLUR', 'Motion blur'], ['EXPOSURE', 'Auto exposure'], ['LENS', 'Lens / grain'], ['SHARPEN', 'Sharpen'],
  ['OCCLUSION', 'HZB occlusion'],
];

const settings = {
  quality: 1,
  debugView: 0,
  lodError: 1.0,
  exposure: 0,
  bloom: 0.05,
  motionBlur: 1,
  aperture: 0.045,
  fogDensity: 0.006,
  split: 0,
  paused: false,
  enabled: new Set(TOGGLES.map(([k]) => k)),
};

const SLIDERS = [
  ['lodError', 'LOD error (px)', 0.25, 8, 0.05, (v) => v.toFixed(2)],
  ['exposure', 'Exposure (EV)', -3, 3, 0.1, (v) => (v > 0 ? '+' : '') + v.toFixed(1)],
  ['bloom', 'Bloom', 0, 0.2, 0.005, (v) => v.toFixed(3)],
  ['aperture', 'Aperture', 0, 0.5, 0.01, (v) => v.toFixed(2)],
  ['fogDensity', 'Fog density', 0, 0.04, 0.001, (v) => v.toFixed(3)],
  ['motionBlur', 'Shutter', 0, 2, 0.05, (v) => v.toFixed(2)],
];

const PASS_COLORS = ['#5fd4ff', '#3d8bff', '#8a7dff', '#ff5fae', '#ffb65c', '#7dffb2', '#c9d6e6'];

function setStage(text, progress, detail) {
  $('loadStage').innerHTML = text;
  if (progress !== undefined) $('loadBar').style.width = `${Math.round(progress * 100)}%`;
  if (detail !== undefined) $('loadDetail').textContent = detail;
}

function fail(err) {
  console.error(err);
  $('loadStage').textContent = 'Failed to start';
  $('loadError').textContent = String(err && err.message ? err.message : err);
  $('loading').classList.remove('done');
}

const fmt = (n) => n.toLocaleString('en-US');
const fmtM = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} K` : `${n}`);

async function main() {
  if (!navigator.gpu) throw new Error('WebGPU is not available in this browser.');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter found.');
  const features = ['timestamp-query'].filter((f) => adapter.features.has(f));
  const device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: {
      maxStorageBuffersPerShaderStage: Math.min(10, adapter.limits.maxStorageBuffersPerShaderStage),
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });
  device.lost.then((info) => { if (info.reason !== 'destroyed') fail(`GPU device lost: ${info.message}`); });
  device.addEventListener('uncapturederror', (e) => console.error('WebGPU:', e.error.message));

  const t0 = performance.now();
  setStage('Building meshlet LOD DAGs…', 0);
  const geometry = await loadGeometry((done, total, next) => {
    setStage(next ? `Clustering &amp; simplifying <b>${next}</b>` : 'Uploading geometry', done / total,
      `${done} / ${total} meshes`);
  });
  const buildSecs = ((performance.now() - t0) / 1000).toFixed(1);
  setStage('Compiling pipelines…', 1, geometry.meshes.map((m) =>
    `${m.name.padEnd(8)} ${fmt(m.sourceTriangles).padStart(9)} tris  ${fmt(m.clusters).padStart(6)} clusters  ${String(m.lodLevels).padStart(2)} LODs  ${m.cached ? 'cached' : `${(m.buildMs / 1000).toFixed(1)} s`}`).join('\n'));

  const world = createWorld();
  const canvas = $('gfx');
  const context = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });
  const renderer = new Renderer(device, context, format, geometry, world);
  await renderer.init();

  const sourceTris = world.meshUseCounts.reduce((s, n, m) => s + n * geometry.meshes[m].sourceTriangles, 0);
  $('srcTris').textContent = fmtM(sourceTris);
  $('clTotal').textContent = fmt(geometry.clusterCount);
  $('geoMem').textContent = `${(geometry.bytes / 1048576).toFixed(0)} MB`;
  console.info(`[aether] geometry ready in ${buildSecs}s; ${world.instanceCount} instances, ${fmt(sourceTris)} source triangles`);

  const camera = new CameraRig(canvas);
  buildUi(camera, renderer);
  window.__aether = { renderer, camera, settings, world };

  // ------------------------------------------------------------ frame loop
  let last = performance.now();
  let sceneTime = 0;
  let wallTime = 0;
  const frameTimes = [];
  let uiTimer = 0;
  let started = false;

  const frame = (now) => {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    wallTime += dt;
    if (!settings.paused) sceneTime += dt;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(320, Math.floor(canvas.clientWidth * dpr));
    const h = Math.max(180, Math.floor(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    renderer.resize(w, h, QUALITY[settings.quality].scale);

    camera.update(dt);
    world.update(wallTime, sceneTime);

    let flags = 0;
    for (const k of settings.enabled) if (FLAG[k]) flags |= FLAG[k];
    renderer.render({
      camera: { pos: camera.pos, forward: camera.forward, fov: camera.fov },
      time: wallTime,
      dt,
      flags,
      cut: camera.consumeCut(),
      debugView: settings.debugView,
      lodError: settings.lodError,
      occlusion: settings.enabled.has('OCCLUSION'),
      coneCull: true,
      exposure: settings.exposure,
      bloom: settings.bloom,
      motionBlur: settings.motionBlur,
      aperture: settings.aperture,
      focusDistance: 0,
      fogDensity: settings.fogDensity,
      split: settings.split,
    });

    if (!started) {
      started = true;
      setTimeout(() => $('loading').classList.add('done'), 250);
    }

    frameTimes.push(dt * 1000);
    if (frameTimes.length > 120) frameTimes.shift();
    uiTimer += dt;
    if (uiTimer > 0.25) {
      uiTimer = 0;
      updateHud(renderer, frameTimes);
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ------------------------------------------------------------ HUD
function buildUi(camera, renderer) {
  const quality = $('quality');
  QUALITY.forEach((q, i) => {
    const b = document.createElement('button');
    b.textContent = q.name;
    b.title = `${Math.round(q.scale * 100)}% render scale`;
    b.onclick = () => { settings.quality = i; sync(); };
    quality.appendChild(b);
  });

  const toggles = $('toggles');
  for (const [key, label] of TOGGLES) {
    const b = document.createElement('button');
    b.className = 'toggle';
    b.textContent = label;
    b.dataset.key = key;
    b.onclick = () => {
      if (settings.enabled.has(key)) settings.enabled.delete(key); else settings.enabled.add(key);
      sync();
    };
    toggles.appendChild(b);
  }

  const sliders = $('sliders');
  for (const [key, label, min, max, step, show] of SLIDERS) {
    const wrap = document.createElement('label');
    wrap.className = 'slider';
    const name = document.createElement('span');
    name.textContent = label;
    const out = document.createElement('output');
    const input = document.createElement('input');
    Object.assign(input, { type: 'range', min, max, step, value: settings[key] });
    input.oninput = () => { settings[key] = Number(input.value); out.textContent = show(settings[key]); };
    out.textContent = show(settings[key]);
    wrap.append(name, out, input);
    sliders.appendChild(wrap);
  }
  // A/B split slider.
  {
    const wrap = document.createElement('label');
    wrap.className = 'slider';
    const name = document.createElement('span');
    name.textContent = 'A/B split (native ↔ TAAU)';
    const out = document.createElement('output');
    const input = document.createElement('input');
    Object.assign(input, { type: 'range', min: 0, max: 0.95, step: 0.01, value: 0, id: 'splitInput' });
    input.oninput = () => { settings.split = Number(input.value); sync(); };
    wrap.append(name, out, input);
    sliders.appendChild(wrap);
  }

  const views = $('views');
  DEBUG_VIEWS.forEach((name, i) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.innerHTML = `<kbd>${(i + 1) % 10}</kbd>`;
    b.append(name);
    b.onclick = () => { settings.debugView = i; sync(); };
    views.appendChild(b);
  });

  const bars = $('bars');
  PASS_NAMES.forEach((name, i) => {
    const n = document.createElement('div');
    n.className = 'name';
    n.style.setProperty('--c', PASS_COLORS[i]);
    n.textContent = name;
    const ms = document.createElement('div');
    ms.className = 'ms';
    ms.id = `pass${i}`;
    ms.textContent = '--';
    const track = document.createElement('div');
    track.className = 'track';
    const fill = document.createElement('div');
    fill.id = `passBar${i}`;
    fill.style.setProperty('--c', PASS_COLORS[i]);
    track.appendChild(fill);
    bars.append(n, ms, track);
  });
  if (!renderer.timestamps) $('gpuTotalMs').textContent = 'timestamps unavailable';

  const CULL = [['Drawn', '#5fd4ff'], ['Occluded (HZB)', '#ffb65c'], ['Back-facing', '#ff5fae'], ['Off-screen', '#4a5563']];
  $('stack').innerHTML = CULL.map(([, c]) => `<div style="background:${c}"></div>`).join('');
  $('legend').innerHTML = CULL.map(([n, c]) => `<span style="--c:${c}">${n}</span>`).join('');

  const panel = $('settings');
  const setCollapsed = (c) => { panel.classList.toggle('collapsed', c); $('settingsState').textContent = c ? 'show' : 'hide'; };
  setCollapsed(window.innerHeight < 820);
  $('settingsHead').onclick = () => setCollapsed(!panel.classList.contains('collapsed'));

  $('camCine').onclick = () => camera.setCinematic();
  $('camFree').onclick = () => camera.takeControl();
  camera.onModeChange(() => sync());

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const k = e.key.toLowerCase();
    if (/^[0-9]$/.test(k)) { settings.debugView = (Number(k) + 9) % 10; sync(); }
    else if (k === 'h') document.body.classList.toggle('hide-ui');
    else if (k === 'p') settings.paused = !settings.paused;
    else if (k === 'c') camera.setCinematic();
    else if (k === 'v') { settings.split = settings.split > 0 ? 0 : 0.5; sync(); }
  });

  function sync() {
    [...quality.children].forEach((b, i) => b.classList.toggle('on', i === settings.quality));
    [...toggles.children].forEach((b) => b.classList.toggle('on', settings.enabled.has(b.dataset.key)));
    [...views.children].forEach((b, i) => b.classList.toggle('on', i === settings.debugView));
    $('camCine').classList.toggle('on', camera.mode === 'cinematic');
    $('camFree').classList.toggle('on', camera.mode === 'free');
    const split = $('splitInput');
    split.value = settings.split;
    split.previousElementSibling.textContent = settings.split > 0 ? `${Math.round(settings.split * 100)}%` : 'off';
    document.body.classList.toggle('split', settings.split > 0);
    $('splitLeft').style.left = `calc(${settings.split * 100}% - 210px)`;
    $('splitRight').style.left = `calc(${settings.split * 100}% + 14px)`;
  }
  sync();
}

function updateHud(renderer, frameTimes) {
  const avg = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
  $('fps').textContent = Math.round(1000 / avg);
  $('frameMs').textContent = `${avg.toFixed(2)} ms`;
  const s = renderer.size;
  $('res').innerHTML = `Render <em>${s.renderW}×${s.renderH}</em> → Output <em>${s.outW}×${s.outH}</em>`;

  // Frame-time sparkline.
  const spark = $('spark');
  const g = spark.getContext('2d');
  const W = spark.width, H = spark.height;
  g.clearRect(0, 0, W, H);
  g.strokeStyle = 'rgba(160,200,255,0.10)';
  g.lineWidth = 1;
  for (const ms of [16.7, 33.3]) {
    const y = H - (ms / 40) * H;
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
  }
  g.strokeStyle = '#5fd4ff';
  g.lineWidth = 2;
  g.beginPath();
  frameTimes.forEach((ms, i) => {
    const x = (i / 119) * W, y = H - Math.min(ms / 40, 1) * H;
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  });
  g.stroke();

  if (renderer.gpuTimes) {
    const total = renderer.gpuTimes.reduce((a, b) => a + b, 0);
    const scale = Math.max(total, 1);
    renderer.gpuTimes.forEach((ms, i) => {
      $(`pass${i}`).textContent = ms.toFixed(2);
      $(`passBar${i}`).style.width = `${Math.min(100, (ms / scale) * 100)}%`;
    });
    $('gpuTotalMs').textContent = `${total.toFixed(2)} ms`;
  }

  const st = renderer.stats;
  if (st) {
    const drawn = st[5] + st[6];
    $('triCount').textContent = fmtM(st[7]);
    $('clDrawn').textContent = `${fmt(drawn)}`;
    $('clDrawn').title = `phase 1: ${fmt(st[5])}, phase 2 (disoccluded): ${fmt(st[6])}`;
    $('clTested').textContent = fmt(st[1]);
    $('instVis').textContent = `${fmt(st[0])} / ${fmt(renderer.world.instanceCount)}`;
    const total = Math.max(1, st[2]);
    const parts = [drawn, st[9], st[4], st[3]];
    [...$('stack').children].forEach((el, i) => { el.style.width = `${(parts[i] / total) * 100}%`; });
  }
}

main().catch(fail);
