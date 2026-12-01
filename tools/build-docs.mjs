// Builds docs/tutorial/*.md into one self-contained HTML page styled like the renderer's HUD.
// No dependencies: a small Markdown subset parser + a WGSL/JS highlighter.
//   node tools/build-docs.mjs            -> docs/tutorial/AETHER-RT-tutorial.html
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const docDir = join(root, 'docs', 'tutorial');
const outFile = join(docDir, 'AETHER-RT-tutorial.html');

// Public locations used for links inside the HTML/PDF (they must work for readers on other machines).
const REPO = 'kururu-zzz/web_gpu_renderer_demo';
const BRANCH = 'main';
const REPO_URL = `https://github.com/${REPO}`;
const SITE_URL = `https://${REPO.split('/')[0]}.github.io/${REPO.split('/')[1]}/`;

// ------------------------------------------------------------------ helpers
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const chapterId = (file) => `ch-${file.replace(/\.md$/, '')}`;

const imageCache = new Map();
async function dataUri(rel) {
  if (!imageCache.has(rel)) {
    const buf = await readFile(join(docDir, rel));
    const type = extname(rel) === '.png' ? 'image/png' : 'image/jpeg';
    imageCache.set(rel, `data:${type};base64,${buf.toString('base64')}`);
  }
  return imageCache.get(rel);
}

// ------------------------------------------------------------------ syntax highlighting
const KEYWORDS = {
  wgsl: 'fn let var const return if else for while loop break continue switch case default struct array select true false discard',
  js: 'const let var function return if else for while of in new class export import from async await this null undefined true false typeof instanceof break continue throw try catch',
  powershell: '',
  html: '',
};
const TYPES = /^(f32|i32|u32|bool|vec[234][fiu]?|mat[234]x[234]f|texture_[a-z0-9_]+|sampler(_comparison)?|atomic|ptr|Float32Array|Uint32Array|ArrayBuffer|Map|Set|Math|GPU[A-Za-z]+|BigUint64Array)$/;

function highlight(code, lang) {
  const kw = new Set((KEYWORDS[lang] || KEYWORDS.js).split(' ').filter(Boolean));
  if (lang === 'text' || lang === '' || lang === 'html' || lang === 'powershell') {
    if (lang === 'html') return esc(code).replace(/(&lt;\/?[a-z]+)/g, '<span class="tk-kw">$1</span>');
    return esc(code).replace(/(\/\/[^\n]*|#[^\n]*)/g, (m) => (lang === 'powershell' && m.startsWith('/') ? m : `<span class="tk-cm">${m}</span>`));
  }
  const re = /(\/\/[^\n]*)|(`(?:\\.|[^`])*`|'(?:\\.|[^'\n])*'|"(?:\\.|[^"\n])*")|(@[a-z_]+)|(\b0x[0-9a-fA-F]+u?\b|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?[uif]?\b)|([A-Za-z_][A-Za-z0-9_]*)(\s*\()?|([\s\S])/g;
  let out = '';
  let m;
  while ((m = re.exec(code))) {
    if (m[1]) out += `<span class="tk-cm">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tk-str">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="tk-attr">${esc(m[3])}</span>`;
    else if (m[4]) out += `<span class="tk-num">${esc(m[4])}</span>`;
    else if (m[5]) {
      const w = m[5];
      if (kw.has(w)) out += `<span class="tk-kw">${w}</span>`;
      else if (TYPES.test(w)) out += `<span class="tk-ty">${w}</span>`;
      else if (m[6]) out += `<span class="tk-fn">${w}</span>`;
      else out += esc(w);
      if (m[6]) out += esc(m[6]);
    } else out += esc(m[7]);
  }
  return out;
}

// ------------------------------------------------------------------ inline markdown
function inline(text) {
  const codes = [];
  let s = text.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    if (/^https?:/.test(href)) return `<a href="${href}" class="ext">${label}</a>`;
    if (/\.md(#.*)?$/.test(href)) return `<a href="#${chapterId(href.replace(/#.*$/, ''))}" class="xref">${label}</a>`;
    // Source links point at the file on GitHub, never at a local path (the PDF would embed it).
    const rel = href.replace(/^(\.\.\/)+/, '');
    return `<a href="${REPO_URL}/blob/${BRANCH}/${rel}" class="src" title="${rel}">${label}</a>`;
  });
  s = s.replace(/⚠ 違い/g, '<span class="chip chip-warn">⚠ 違い</span>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
  return s;
}

// ------------------------------------------------------------------ block markdown
async function blocks(lines, ctx) {
  let html = '';
  let i = 0;
  const isBlank = (l) => !l.trim();
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    // fenced code
    const fence = line.match(/^```(\w*)/);
    if (fence) {
      const lang = fence[1] || 'text';
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
      i++;
      html += `<div class="code"><span class="lang">${esc(lang)}</span><pre><code>${highlight(body.join('\n'), lang)}</code></pre></div>\n`;
      continue;
    }

    // headings
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      if (level === 1) { i++; continue; } // chapter titles are rendered by the chapter header
      ctx.n++;
      const id = `${ctx.id}-${ctx.n}`;
      if (level === 2) ctx.toc.push({ id, text: h[2] });
      html += `<h${level} id="${id}">${inline(h[2])}</h${level}>\n`;
      i++;
      continue;
    }

    // figure
    const img = line.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
    if (img) {
      // SVG diagrams are inlined so their text stays crisp and selectable (also in the PDF).
      const svg = img[2].endsWith('.svg');
      const media = svg
        ? (await readFile(join(docDir, img[2]), 'utf8')).replace(/<\?xml[^>]*>\s*/, '')
        : `<img src="${await dataUri(img[2])}" alt="">`;
      html += `<figure${svg ? ' class="diagram"' : ''}>${media}<figcaption>${inline(img[1])}</figcaption></figure>\n`;
      i++;
      continue;
    }

    // table
    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const cells = (r) => r.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      html += `<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>`;
      html += body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('');
      html += '</tbody></table></div>\n';
      continue;
    }

    // blockquote / callout
    if (line.startsWith('>')) {
      const inner = [];
      while (i < lines.length && lines[i].startsWith('>')) inner.push(lines[i++].replace(/^>\s?/, ''));
      const first = inner.find((l) => l.trim()) || '';
      let kind = 'note', label = 'NOTE';
      if (first.startsWith('**[DX12]**')) {
        kind = 'dx12'; label = 'DirectX 12';
        inner[inner.indexOf(first)] = first.replace('**[DX12]**', '').trim();
      } else if (first.startsWith('補足')) {
        kind = 'note'; label = '補足';
        inner[inner.indexOf(first)] = first.replace(/^補足[：:]\s*/, '');
      }
      html += `<aside class="callout ${kind}"><div class="callout-label">${label}</div>${await blocks(inner, ctx)}</aside>\n`;
      continue;
    }

    // lists (one level, with lazy continuation)
    const li = line.match(/^(\s*)(-|\d+\.)\s+(.*)$/);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)(-|\d+\.)\s+(.*)$/);
        if (m && m[1].length < 2) { items.push(m[3]); i++; continue; }
        if (m && items.length) { items[items.length - 1] += `\n${lines[i].trim()}`; i++; continue; }
        if (!isBlank(lines[i]) && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1] += ` ${lines[i].trim()}`; i++; continue; }
        break;
      }
      const tag = ordered ? 'ol' : 'ul';
      const task = items.every((t) => /^\[[ x]\]/.test(t));
      html += `<${tag}${task ? ' class="tasks"' : ''}>`;
      for (const t of items) {
        const [head, ...nested] = t.split('\n');
        const body = task ? head.replace(/^\[[ x]\]\s*/, '') : head;
        const sub = nested.length ? `<ul>${nested.map((n) => `<li>${inline(n.replace(/^(-|\d+\.)\s+/, ''))}</li>`).join('')}</ul>` : '';
        html += `<li>${inline(body)}${sub}</li>`;
      }
      html += `</${tag}>\n`;
      continue;
    }

    // paragraph
    const para = [];
    while (i < lines.length && !isBlank(lines[i]) && !/^(```|#{1,4}\s|\||>|!\[|\s*(-|\d+\.)\s)/.test(lines[i])) para.push(lines[i++].trim());
    if (!para.length) { para.push(lines[i++]); }
    html += `<p>${inline(para.join(''))}</p>\n`;
  }
  return html;
}

// ------------------------------------------------------------------ assemble
const files = (await readdir(docDir)).filter((f) => /^(\d\d|[A-Z])-.*\.md$/.test(f)).sort((a, b) => {
  const rank = (f) => (/^\d/.test(f) ? 0 : 1);
  return rank(a) - rank(b) || a.localeCompare(b);
});

const intro = await readFile(join(docDir, 'README.md'), 'utf8');
const chapters = [];
for (const file of ['README.md', ...files]) {
  const md = (file === 'README.md' ? intro : await readFile(join(docDir, file), 'utf8')).replace(/\r\n/g, '\n');
  const lines = md.split('\n');
  const title = (lines.find((l) => l.startsWith('# ')) || '# ').slice(2);
  let num = '', name = title;
  const m = title.match(/^(\d\d)\.\s*(.*)$/) || title.match(/^付録\s*([A-Z])[：:]\s*(.*)$/);
  if (m) { num = m[1]; name = m[2]; }
  if (file === 'README.md') { num = '—'; name = 'この教材について'; }
  // drop "次 → [..]" navigation lines; the page is continuous
  const body = lines.filter((l) => !/^次 → /.test(l));
  const ctx = { id: chapterId(file), n: 0, toc: [] };
  const html = await blocks(body, ctx);
  chapters.push({ file, id: ctx.id, num, name, html, toc: ctx.toc, appendix: /^[A-Z]-/.test(file) });
}

const cover = await dataUri('assets/cover.jpg');
const now = new Date();
const built = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const nav = chapters.map((c) => `<a href="#${c.id}" class="nav-ch"><span class="nav-num">${esc(c.num)}</span><span>${esc(c.name)}</span></a>`).join('\n');

const toc = chapters.filter((c) => c.file !== 'README.md').map((c) => `
  <a class="toc-row" href="#${c.id}">
    <span class="toc-num">${esc(c.num)}</span>
    <span class="toc-name">${esc(c.name)}</span>
    <span class="toc-sub">${c.toc.slice(0, 4).map((t) => esc(t.text.replace(/`/g, ''))).join(' · ')}</span>
  </a>`).join('');

const sections = chapters.map((c) => `
<section class="chapter${c.appendix ? ' appendix' : ''}" id="${c.id}">
  <header class="chapter-head">
    <div class="eyebrow">${c.appendix ? 'APPENDIX' : c.file === 'README.md' ? 'INTRODUCTION' : 'CHAPTER'}</div>
    <div class="chapter-title"><span class="chapter-num">${esc(c.num)}</span><h1>${esc(c.name)}</h1></div>
    <div class="rule"></div>
  </header>
  ${c.html}
</section>`).join('\n');

const css = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'docs.css'), 'utf8');

const page = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>AETHER/RT 実装教材</title>
<style>${css}</style>
</head>
<body>
<nav class="sidebar">
  <div class="brand">AETHER<span>/</span>RT</div>
  <div class="brand-sub">実装教材 · WebGPU</div>
  <div class="nav-list">${nav}</div>
  <div class="legend-box">
    <div class="legend-row"><span class="swatch dx12"></span>DirectX 12 との対応</div>
    <div class="legend-row"><span class="swatch warn"></span>DX12 との違い</div>
  </div>
</nav>

<main>
<section class="cover">
  <img class="cover-img" src="${cover}" alt="">
  <div class="cover-shade"></div>
  <div class="cover-text">
    <div class="brand big">AETHER<span>/</span>RT</div>
    <h1 class="cover-title"><span class="nb">WebGPU</span> <span class="nb">仮想化ジオメトリ・レンダラ</span><br><span class="nb">ゼロからの実装教材</span></h1>
    <p class="cover-lead">Meshlet LOD DAG · GPU 駆動カリング · Deferred PBR · TAAU · ポストプロセス<br>DirectX 12 との対応注釈つき</p>
    <div class="cover-stats">
      <div><b>512 M</b><span>source triangles</span></div>
      <div><b>7.6 ms</b><span>GPU / frame · 1080p</span></div>
      <div><b>RTX 2070</b><span>SUPER で実測</span></div>
      <div><b>0</b><span>external dependencies</span></div>
    </div>
    <div class="cover-links">
      <a class="btn primary" href="${SITE_URL}">▶ ライブデモを開く</a>
      <a class="btn" href="${SITE_URL}tutorial/AETHER-RT-tutorial.pdf">PDF 版</a>
      <a class="btn" href="${REPO_URL}">ソースコード</a>
    </div>
    <div class="cover-url">${SITE_URL}</div>
  </div>
  <div class="cover-foot">Edition ${built}</div>
</section>

<section class="toc-page">
  <div class="eyebrow">CONTENTS</div>
  <h1 class="toc-title">目次</h1>
  <div class="rule"></div>
  <div class="toc">${toc}</div>
</section>

${sections}
</main>
</body>
</html>`;

await writeFile(outFile, page);
console.log(`wrote ${outFile} (${(page.length / 1024).toFixed(0)} KB, ${chapters.length} sections)`);
