'use strict';
/* 오프라인 PDF 편집기 — pdf.js(렌더링) + pdf-lib(저장/페이지 편집). 서버 통신 없음. */

const pdfjsLib = window.pdfjsLib;
if (window.SINGLE) {   // 단일 HTML 모드: 워커를 문서 안에서 꺼내 blob으로 실행
  const w = document.getElementById('pdfWorker').textContent.replace(/<\\\/script/g, '</script');
  pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([w], { type: 'text/javascript' }));
} else pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
const { PDFDocument, degrees } = PDFLib;

const FONT = '"Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic","Noto Sans CJK KR",sans-serif';
const $ = (id) => document.getElementById(id);
const PALETTE = ['#000000', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#ffffff'];
const RANGES = { pen: [1, 20, '굵기'], hl: [6, 40, '굵기'], shape: [1, 16, '굵기'], text: [8, 96, '글자 크기'] };
const TOOLS = [
  ['hand', '✋', '보기'], ['select', '👆', '선택'], ['pen', '✏️', '펜'], ['hl', '🖍️', '형광펜'],
  ['text', '🅣', '텍스트'], ['shape', '▭', '도형'], ['cover', '⬜', '가리기'], ['erase', '🧽', '지우개'],
  ['image', '🖼️', '이미지'], ['sign', '✍️', '서명'],
];

const S = {
  bytes: null, name: 'document.pdf', pdf: null,
  pages: [],            // {proxy,w,h,wrap,canvas,ov,task,drawn,vis}
  anns: [],             // 페이지별 주석 배열
  undo: [],
  tool: 'hand',
  col: { pen: '#e53935', hl: '#fdd835', shape: '#e53935', text: '#000000' },
  siz: { pen: 3, hl: 18, shape: 3, text: 20 },
  zoomMul: 1, fit: 1, cur: 0, sel: null, dirty: false, G: null, ptrs: new Set(), obs: null,
};

/* ───────── 유틸 ───────── */
function toast(msg, ms = 2200) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
function busy(msg) { $('busyMsg').textContent = msg || '처리 중…'; $('busy').hidden = false; }
function idle() { $('busy').hidden = true; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const hasAnns = () => S.anns.some((l) => l && l.length);
const cloneAnns = () => S.anns.map((l) => (l ? l.map((a) => ({ ...a })) : l));
const baseName = () => S.name.replace(/\.pdf$/i, '');

function readFile(file) {
  return new Promise((res, rej) => {
    const r = new FileReader(); r.onload = () => res(new Uint8Array(r.result)); r.onerror = () => rej(r.error);
    r.readAsArrayBuffer(file);
  });
}

/* ───────── 주석 그리기 / 도형 계산 ───────── */
const mctx = document.createElement('canvas').getContext('2d');
function measureText(a) {
  mctx.font = `${a.size}px ${FONT}`;
  const lines = a.text.split('\n');
  const lh = a.size * 1.25;
  return { w: Math.max(...lines.map((l) => mctx.measureText(l || ' ').width)), h: lines.length * lh, lh, lines };
}

function drawAnn(ctx, a, k = 1) {
  ctx.save(); ctx.scale(k, k);
  if (a.t === 'path') {
    ctx.globalAlpha = a.alpha ?? 1; ctx.strokeStyle = a.color; ctx.fillStyle = a.color;
    ctx.lineWidth = a.w; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const p = a.pts;
    if (p.length === 1) { ctx.beginPath(); ctx.arc(p[0][0], p[0][1], a.w / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.beginPath(); ctx.moveTo(p[0][0], p[0][1]);
      for (let i = 1; i < p.length - 1; i++) {
        const mx = (p[i][0] + p[i + 1][0]) / 2, my = (p[i][1] + p[i + 1][1]) / 2;
        ctx.quadraticCurveTo(p[i][0], p[i][1], mx, my);
      }
      const l = p[p.length - 1]; ctx.lineTo(l[0], l[1]); ctx.stroke();
    }
  } else if (a.t === 'rect') {
    if (a.fill) { ctx.fillStyle = a.fill; ctx.fillRect(a.x, a.y, a.w, a.h); }
    else { ctx.strokeStyle = a.color; ctx.lineWidth = a.sw; ctx.lineJoin = 'round'; ctx.strokeRect(a.x, a.y, a.w, a.h); }
  } else if (a.t === 'text') {
    const m = measureText(a);
    ctx.fillStyle = a.color; ctx.font = `${a.size}px ${FONT}`; ctx.textBaseline = 'top';
    m.lines.forEach((l, i) => ctx.fillText(l, a.x, a.y + i * m.lh));
  } else if (a.t === 'img') {
    ctx.drawImage(a.src, a.x, a.y, a.w, a.h);
  }
  ctx.restore();
}

function bbox(a) {
  if (a.t === 'path') {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const [x, y] of a.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const h = a.w / 2; return { x: x0 - h, y: y0 - h, w: x1 - x0 + a.w, h: y1 - y0 + a.w };
  }
  if (a.t === 'text') { const m = measureText(a); return { x: a.x, y: a.y, w: m.w, h: m.h }; }
  return { x: a.x, y: a.y, w: a.w, h: a.h };
}
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0; t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function hit(a, x, y, tol) {
  if (a.t === 'path') {
    const p = a.pts, r = a.w / 2 + tol;
    if (p.length === 1) return Math.hypot(x - p[0][0], y - p[0][1]) <= r;
    for (let i = 1; i < p.length; i++) if (distSeg(x, y, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]) <= r) return true;
    return false;
  }
  const b = bbox(a);
  return x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol;
}
function topHit(i, x, y) {
  const tol = 8 / zoomPx(); const l = S.anns[i] || [];
  for (let k = l.length - 1; k >= 0; k--) if (hit(l[k], x, y, tol)) return l[k];
  return null;
}
function moveAnn(a, dx, dy) {
  if (a.t === 'path') a.pts = a.pts.map(([x, y]) => [x + dx, y + dy]);
  else { a.x += dx; a.y += dy; }
}

/* ───────── 실행 취소 ───────── */
function pushUndo() {
  S.undo.push({ kind: 'ann', anns: cloneAnns() });
  if (S.undo.length > 40) S.undo.shift();
  S.dirty = true; updateUI();
}
async function undo() {
  const e = S.undo.pop(); if (!e) return;
  S.sel = null;
  if (e.kind === 'ann') { S.anns = e.anns; redrawAll(); }
  else { busy('되돌리는 중…'); try { await loadDoc(e.bytes, true); S.anns = e.anns; redrawAll(); } finally { idle(); } if (!$('pagesModal').hidden) buildGrid(); }
  updateUI();
}

/* ───────── 문서 열기 / 렌더링 ───────── */
async function openFile(file) {
  if (!file) return;
  if (S.dirty && !confirm('저장하지 않은 변경 사항이 있습니다. 새 파일을 열까요?')) return;
  busy('PDF 여는 중…');
  try {
    const bytes = await readFile(file);
    try { await PDFDocument.load(bytes); }
    catch (e) {
      if (/encrypt/i.test(e.message || e.name)) throw new Error('암호로 보호된 PDF는 편집할 수 없습니다. 암호를 해제한 파일을 사용해 주세요.');
      throw new Error('PDF를 읽을 수 없습니다. 손상된 파일일 수 있습니다.');
    }
    S.name = file.name || 'document.pdf'; S.undo = []; S.anns = []; S.sel = null; S.dirty = false; S.zoomMul = 1; S.cur = 0;
    await loadDoc(bytes);
    $('title').textContent = S.name;
    $('empty').hidden = true; $('pageInd').hidden = false; $('zoomBox').hidden = false;
    $('scroller').scrollTo(0, 0);
  } catch (e) { alert(e.message || e); }
  finally { idle(); updateUI(); }
}

async function loadDoc(bytes, keepScroll) {
  const sc = $('scroller'), st = sc.scrollTop, sl = sc.scrollLeft;
  teardown();
  S.bytes = bytes;
  S.pdf = await pdfjsLib.getDocument({
    data: bytes.slice(),
    ...(window.SINGLE ? {} : { cMapUrl: 'lib/cmaps/', cMapPacked: true, standardFontDataUrl: 'lib/standard_fonts/' }),
  }).promise;
  const host = $('pages'); host.innerHTML = '';
  S.pages = [];
  for (let i = 0; i < S.pdf.numPages; i++) {
    const proxy = await S.pdf.getPage(i + 1); const vp = proxy.getViewport({ scale: 1 });
    const wrap = document.createElement('div'); wrap.className = 'page';
    const pn = document.createElement('span'); pn.className = 'pn'; pn.textContent = i + 1;
    wrap.appendChild(pn);
    host.appendChild(wrap);
    const P = { proxy, w: vp.width, h: vp.height, wrap, canvas: null, ov: null, task: null, drawn: 0, vis: false };
    wrap.dataset.i = i; wireWrap(i, wrap);
    S.pages.push(P);
  }
  while (S.anns.length < S.pages.length) S.anns.push([]);
  fitWidth(false);
  layout();
  S.obs = new IntersectionObserver((es) => {
    for (const en of es) {
      const i = +en.target.dataset.i; if (!S.pages[i]) continue;
      S.pages[i].vis = en.isIntersecting;
      if (en.isIntersecting) renderPage(i); else release(i);
    }
  }, { root: sc, rootMargin: '120% 0px' });
  S.pages.forEach((P) => S.obs.observe(P.wrap));
  if (keepScroll) { sc.scrollTop = st; sc.scrollLeft = sl; }
  S.cur = clamp(S.cur, 0, S.pages.length - 1);
  applyToolUI(); updateInd();
}
function teardown() {
  if (S.obs) { S.obs.disconnect(); S.obs = null; }
  S.pages.forEach((P) => P.task && P.task.cancel());
  if (S.pdf) { S.pdf.destroy(); S.pdf = null; }
  S.pages = [];
}

const zoomPx = () => S.fit * S.zoomMul;
function fitWidth(reset = true) {
  const maxW = Math.max(...S.pages.map((p) => p.w), 1);
  S.fit = ($('scroller').clientWidth - 16) / maxW;
  if (reset) S.zoomMul = 1;
}
function layout() {
  const z = zoomPx();
  S.pages.forEach((P, i) => {
    P.wrap.style.width = P.w * z + 'px'; P.wrap.style.height = P.h * z + 'px';
    if (P.vis) renderPage(i);
  });
}

async function renderPage(i) {
  const P = S.pages[i]; if (!P) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let scale = zoomPx() * dpr;
  const maxPx = 7e6; if (P.w * P.h * scale * scale > maxPx) scale = Math.sqrt(maxPx / (P.w * P.h));
  ensureOverlay(i, scale);
  if (P.drawn === scale && !P.task) return;
  if (P.task) { P.task.cancel(); P.task = null; }
  const vp = P.proxy.getViewport({ scale });
  const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const task = P.proxy.render({ canvasContext: c.getContext('2d'), viewport: vp });
  P.task = task;
  try { await task.promise; } catch (e) { if (e && e.name === 'RenderingCancelledException') return; console.error(e); return; }
  if (P.task !== task) return;
  P.task = null; P.drawn = scale;
  if (!P.vis && !P.wrap.isConnected) return;
  if (P.canvas) P.canvas.remove();
  P.canvas = c; P.wrap.insertBefore(c, P.ov || P.wrap.querySelector('.pn'));
}
function ensureOverlay(i, scale) {
  const P = S.pages[i];
  if (!P.ov) { P.ov = document.createElement('canvas'); P.ov.className = 'ov'; P.wrap.insertBefore(P.ov, P.wrap.querySelector('.pn')); }
  const w = Math.ceil(P.w * scale), h = Math.ceil(P.h * scale);
  if (P.ov.width !== w || P.ov.height !== h) { P.ov.width = w; P.ov.height = h; }
  redrawPage(i);
}
function release(i) {
  const P = S.pages[i]; if (!P) return;
  if (P.task) { P.task.cancel(); P.task = null; }
  if (P.canvas) { P.canvas.width = P.canvas.height = 0; P.canvas.remove(); P.canvas = null; }
  if (P.ov) { P.ov.width = P.ov.height = 0; P.ov.remove(); P.ov = null; }
  P.drawn = 0;
}

function redrawPage(i, extra) {
  const P = S.pages[i]; if (!P || !P.ov || !P.ov.width) return;
  const ctx = P.ov.getContext('2d'); const k = P.ov.width / P.w;
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, P.ov.width, P.ov.height);
  for (const a of S.anns[i] || []) drawAnn(ctx, a, k);
  if (extra) drawAnn(ctx, extra, k);
  if (S.sel && S.sel.i === i) {
    const b = bbox(S.sel.a), z = zoomPx();
    ctx.save(); ctx.scale(k, k);
    ctx.strokeStyle = '#4c8dff'; ctx.lineWidth = 1.5 / z; ctx.setLineDash([5 / z, 4 / z]);
    ctx.strokeRect(b.x - 3 / z, b.y - 3 / z, b.w + 6 / z, b.h + 6 / z);
    if (S.sel.a.t !== 'path') {
      ctx.setLineDash([]); ctx.fillStyle = '#4c8dff'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 / z;
      ctx.beginPath(); ctx.arc(b.x + b.w + 3 / z, b.y + b.h + 3 / z, 9 / z, 0, 7); ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }
}
const redrawAll = () => S.pages.forEach((_, i) => redrawPage(i));

/* ───────── 스크롤 / 줌 ───────── */
function updateInd() {
  if (!S.pages.length) return;
  const sc = $('scroller'), mid = sc.scrollTop + sc.clientHeight / 2; const top = $('pages').offsetTop;
  let best = 0, bd = 1e12;
  S.pages.forEach((P, i) => { const c = top + P.wrap.offsetTop + P.wrap.offsetHeight / 2 - $('pages').offsetTop; const d = Math.abs(c - mid); if (d < bd) { bd = d; best = i; } });
  S.cur = best; $('pageInd').textContent = `${best + 1} / ${S.pages.length}`;
}
$('scroller').addEventListener('scroll', () => requestAnimationFrame(updateInd), { passive: true });

function setZoom(mul, cx, cy) {
  mul = clamp(mul, 0.4, 6);
  const sc = $('scroller'), r = mul / S.zoomMul;
  cx = cx ?? sc.clientWidth / 2; cy = cy ?? sc.clientHeight / 2;
  const px = sc.scrollLeft + cx, py = sc.scrollTop + cy;
  S.zoomMul = mul; layout();
  sc.scrollLeft = px * r - cx; sc.scrollTop = py * r - cy;
  updateInd();
}
$('zIn').onclick = () => setZoom(S.zoomMul * 1.25);
$('zOut').onclick = () => setZoom(S.zoomMul / 1.25);
$('zFit').onclick = () => { fitWidth(); layout(); updateInd(); };
window.addEventListener('resize', () => { if (S.pages.length) { fitWidth(false); layout(); } });
$('scroller').addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); setZoom(S.zoomMul * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.offsetX, e.offsetY); } }, { passive: false });

// 두 손가락 핀치 줌
(function pinch() {
  const sc = $('scroller'), host = $('pages'); let g = null;
  const info = (t) => {
    const a = t[0], b = t[1], r = sc.getBoundingClientRect();
    return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), cx: (a.clientX + b.clientX) / 2 - r.left, cy: (a.clientY + b.clientY) / 2 - r.top };
  };
  sc.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2 && S.pages.length) {
      const i = info(e.touches);
      g = { d0: i.d, c0: i, mul0: S.zoomMul, s: 1, cx: i.cx, cy: i.cy, sl: sc.scrollLeft, st: sc.scrollTop };
      S.G = null; S.ptrs.clear(); redrawAll();
      host.style.willChange = 'transform';
    }
  }, { passive: true });
  sc.addEventListener('touchmove', (e) => {
    if (!g || e.touches.length < 2) return;
    e.preventDefault();
    const i = info(e.touches);
    g.s = clamp(g.mul0 * (i.d / g.d0), 0.4, 6) / g.mul0; g.cx = i.cx; g.cy = i.cy;
    const px = g.sl + g.c0.cx, py = g.st + g.c0.cy;
    host.style.transform = `translate(${g.cx + g.sl - px * g.s}px,${g.cy + g.st - py * g.s}px) scale(${g.s})`;
  }, { passive: false });
  const end = (e) => {
    if (!g || e.touches.length >= 2) return;
    host.style.transform = ''; host.style.willChange = '';
    const px = g.sl + g.c0.cx, py = g.st + g.c0.cy, s = g.s, cx = g.cx, cy = g.cy;
    S.zoomMul = g.mul0 * s; g = null; layout();
    sc.scrollLeft = px * s - cx; sc.scrollTop = py * s - cy; updateInd();
  };
  sc.addEventListener('touchend', end); sc.addEventListener('touchcancel', end);
})();

/* ───────── 도구 UI ───────── */
function buildTools() {
  const nav = $('tools');
  TOOLS.forEach(([id, ic, lb]) => {
    const b = document.createElement('button'); b.className = 'tool'; b.dataset.tool = id;
    b.innerHTML = `<span>${ic}</span><small>${lb}</small>`; b.onclick = () => setTool(id); nav.appendChild(b);
  });
  const sw = $('swatches');
  PALETTE.forEach((c) => { const b = document.createElement('button'); b.className = 'sw'; b.style.background = c; b.dataset.c = c; b.onclick = () => setColor(c); sw.appendChild(b); });
}
function setTool(id) {
  if (!S.pages.length && id !== 'hand') { toast('먼저 PDF를 열어 주세요'); return; }
  S.tool = id; S.sel = null; redrawAll();
  if (id === 'image') { $('fileImg').click(); S.tool = 'select'; }
  else if (id === 'sign') { openSign(); S.tool = 'select'; }
  applyToolUI(); updateUI();
}
function applyToolUI() {
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === S.tool));
  document.body.classList.toggle('drawing', S.tool !== 'hand');
  updateCtx();
}
function ctxKey() {
  if (S.sel) { const a = S.sel.a; return a.t === 'path' ? (a.alpha < 1 ? 'hl' : 'pen') : a.t === 'rect' && !a.fill ? 'shape' : a.t === 'text' ? 'text' : null; }
  return ({ pen: 'pen', hl: 'hl', shape: 'shape', text: 'text' })[S.tool] || null;
}
function updateCtx() {
  const key = ctxKey(), sel = S.sel;
  $('ctx').hidden = !(key || sel);
  $('swatches').hidden = $('sizeBox').hidden = !key;
  $('btnEdit').hidden = !(sel && sel.a.t === 'text');
  $('btnDel').hidden = !sel;
  if (!key) return;
  const [mn, mx, lb] = RANGES[key]; const a = sel && sel.a;
  const sz = $('size'); sz.min = mn; sz.max = mx; $('sizeLabel').textContent = lb;
  sz.value = a ? (a.t === 'text' ? a.size : a.t === 'rect' ? a.sw : a.w) : S.siz[key];
  const col = a ? a.color : S.col[key];
  document.querySelectorAll('.sw').forEach((b) => b.classList.toggle('on', b.dataset.c === col));
}
function setColor(c) {
  const key = ctxKey(); if (!key) return;
  if (S.sel) { pushUndo(); S.sel.a.color = c; redrawPage(S.sel.i); } else S.col[key] = c;
  updateCtx();
}
let sliderSnap = false;
$('size').addEventListener('input', (e) => {
  const key = ctxKey(), v = +e.target.value; if (!key) return;
  if (S.sel) {
    if (!sliderSnap) { pushUndo(); sliderSnap = true; }
    const a = S.sel.a; if (a.t === 'text') a.size = v; else if (a.t === 'rect') a.sw = v; else a.w = v;
    redrawPage(S.sel.i);
  } else S.siz[key] = v;
});
$('size').addEventListener('change', () => (sliderSnap = false));
$('btnDel').onclick = () => { if (!S.sel) return; pushUndo(); const l = S.anns[S.sel.i]; l.splice(l.indexOf(S.sel.a), 1); const i = S.sel.i; S.sel = null; redrawPage(i); updateCtx(); };
$('btnEdit').onclick = () => { if (S.sel && S.sel.a.t === 'text') openText(S.sel.i, S.sel.a); };

function updateUI() {
  const has = S.pages.length > 0;
  $('btnUndo').disabled = !S.undo.length; $('btnSave').disabled = !has; $('btnPages').disabled = !has;
  $('pmUndo').disabled = !S.undo.length;
  updateCtx();
}

/* ───────── 포인터 입력(그리기/선택) ───────── */
function wireWrap(i, wrap) {
  wrap.addEventListener('pointerdown', (e) => onDown(e, i));
  wrap.addEventListener('pointermove', (e) => onMove(e, i));
  wrap.addEventListener('pointerup', (e) => onUp(e, i));
  wrap.addEventListener('pointercancel', () => { S.ptrs.clear(); if (S.G) { S.G = null; redrawPage(i); } });
}
function pt(e, i) {
  const P = S.pages[i], r = P.wrap.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * P.w, ((e.clientY - r.top) / r.height) * P.h];
}
function onDown(e, i) {
  if (S.tool === 'hand' || (e.pointerType === 'mouse' && e.button !== 0)) return;
  S.ptrs.add(e.pointerId);
  if (S.ptrs.size > 1) { S.G = null; redrawPage(i); return; }   // 두 번째 손가락 → 핀치로 넘김
  e.preventDefault();
  try { S.pages[i].wrap.setPointerCapture(e.pointerId); } catch (_) {}
  const [x, y] = pt(e, i), z = zoomPx(), t = S.tool;
  S.cur = i;
  if (t === 'pen' || t === 'hl') {
    const w = S.siz[t], ann = { t: 'path', pts: [[x, y]], color: S.col[t], w, alpha: t === 'hl' ? 0.35 : 1 };
    S.G = { i, kind: 'draw', ann };
  } else if (t === 'shape' || t === 'cover') {
    const ann = t === 'cover' ? { t: 'rect', x, y, w: 0, h: 0, fill: '#ffffff', cover: true } : { t: 'rect', x, y, w: 0, h: 0, color: S.col.shape, sw: S.siz.shape };
    S.G = { i, kind: 'rect', ann, x0: x, y0: y };
  } else if (t === 'text') {
    S.G = { i, kind: 'tap', x, y, moved: false };
  } else if (t === 'erase') {
    S.G = { i, kind: 'erase', snap: false }; eraseAt(i, x, y);
  } else if (t === 'select') {
    const sel = S.sel && S.sel.i === i ? S.sel.a : null;
    if (sel && sel.t !== 'path') {
      const b = bbox(sel);
      if (Math.hypot(x - (b.x + b.w), y - (b.y + b.h)) <= 18 / z) {
        S.G = { i, kind: 'resize', a: sel, snap: false, b, size0: sel.size };
        return;
      }
    }
    const a = topHit(i, x, y);
    S.sel = a ? { i, a } : null;
    S.G = a ? { i, kind: 'move', a, lx: x, ly: y, snap: false } : null;
    redrawAll(); updateCtx();
  }
}
function eraseAt(i, x, y) {
  const a = topHit(i, x, y); if (!a) return;
  if (!S.G.snap) { pushUndo(); S.G.snap = true; }
  const l = S.anns[i]; l.splice(l.indexOf(a), 1); redrawPage(i);
}
function onMove(e, i) {
  const G = S.G; if (!G || G.i !== i || S.ptrs.size > 1) return;
  e.preventDefault();
  const [x, y] = pt(e, i);
  if (G.kind === 'draw') {
    const l = G.ann.pts[G.ann.pts.length - 1];
    if (Math.hypot(x - l[0], y - l[1]) * zoomPx() < 1.2) return;
    G.ann.pts.push([x, y]); redrawPage(i, G.ann);
  } else if (G.kind === 'rect') {
    G.ann.x = Math.min(G.x0, x); G.ann.y = Math.min(G.y0, y); G.ann.w = Math.abs(x - G.x0); G.ann.h = Math.abs(y - G.y0);
    redrawPage(i, G.ann);
  } else if (G.kind === 'tap') {
    if (Math.hypot(x - G.x, y - G.y) * zoomPx() > 8) G.moved = true;
  } else if (G.kind === 'erase') eraseAt(i, x, y);
  else if (G.kind === 'move') {
    if (!G.snap) { if (Math.hypot(x - G.lx, y - G.ly) * zoomPx() < 3) return; pushUndo(); G.snap = true; }
    moveAnn(G.a, x - G.lx, y - G.ly); G.lx = x; G.ly = y; redrawPage(i);
  } else if (G.kind === 'resize') {
    if (!G.snap) { pushUndo(); G.snap = true; }
    const a = G.a, b = G.b;
    if (a.t === 'text') a.size = clamp(G.size0 * Math.max(0.2, (x - a.x) / Math.max(b.w, 1)), 6, 200);
    else if (a.t === 'img') { a.w = Math.max(10, x - a.x); a.h = a.w * (b.h / b.w); }
    else { a.w = Math.max(4, x - a.x); a.h = Math.max(4, y - a.y); }
    redrawPage(i);
  }
}
function onUp(e, i) {
  S.ptrs.delete(e.pointerId);
  const G = S.G; if (!G || G.i !== i) return;
  S.G = null;
  if (G.kind === 'draw') { pushUndo(); S.anns[i].push(G.ann); }
  else if (G.kind === 'rect') { if (G.ann.w < 2 && G.ann.h < 2) { redrawPage(i); return; } pushUndo(); S.anns[i].push(G.ann); }
  else if (G.kind === 'tap' && !G.moved) {
    const hitA = topHit(i, G.x, G.y);
    if (hitA && hitA.t === 'text') { S.sel = { i, a: hitA }; openText(i, hitA); } else openText(i, null, G.x, G.y);
    return;
  }
  redrawPage(i); updateUI();
}

/* ───────── 텍스트 ───────── */
let textCtx = null;
function openText(i, ann, x, y) {
  textCtx = { i, ann, x, y }; $('textInput').value = ann ? ann.text : '';
  $('textModal').hidden = false; setTimeout(() => $('textInput').focus(), 50);
}
$('textOk').onclick = () => {
  const v = $('textInput').value.replace(/\s+$/, ''); const c = textCtx; $('textModal').hidden = true; if (!c) return;
  if (c.ann) { if (v) { pushUndo(); c.ann.text = v; } }
  else if (v) { pushUndo(); const a = { t: 'text', x: c.x, y: c.y, text: v, size: S.siz.text, color: S.col.text }; S.anns[c.i].push(a); }
  redrawPage(c.i); updateUI();
};

/* ───────── 이미지 / 서명 ───────── */
function addImageAnn(src, w, h) {
  const i = S.cur, P = S.pages[i];
  const tw = Math.min(P.w * 0.4, w), th = tw * (h / w);
  pushUndo();
  const a = { t: 'img', src, x: (P.w - tw) / 2, y: (P.h - th) / 2, w: tw, h: th };
  S.anns[i].push(a); S.tool = 'select'; S.sel = { i, a };
  applyToolUI(); redrawAll(); updateUI();
  toast('끌어서 이동, 오른쪽 아래 점으로 크기 조절');
}
$('fileImg').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const url = URL.createObjectURL(f);
  const img = new Image();
  img.onload = () => {
    const m = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * m); c.height = Math.round(img.height * m);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
    addImageAnn(c, c.width, c.height);
  };
  img.onerror = () => toast('이미지를 불러올 수 없습니다');
  img.src = url;
};
const pad = $('signPad'); let padDraw = null, padPts = [];
function openSign() { $('signModal').hidden = false; padPts = []; padClear(); }
function padClear() { const c = pad.getContext('2d'); c.clearRect(0, 0, pad.width, pad.height); padPts = []; }
function padPos(e) { const r = pad.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * pad.width, ((e.clientY - r.top) / r.height) * pad.height]; }
pad.addEventListener('pointerdown', (e) => { e.preventDefault(); pad.setPointerCapture(e.pointerId); padDraw = padPos(e); const c = pad.getContext('2d'); c.fillStyle = '#000'; c.beginPath(); c.arc(padDraw[0], padDraw[1], 2.5, 0, 7); c.fill(); padPts.push(padDraw); });
pad.addEventListener('pointermove', (e) => { if (!padDraw) return; const p = padPos(e), c = pad.getContext('2d'); c.strokeStyle = '#000'; c.lineWidth = 5; c.lineCap = 'round'; c.beginPath(); c.moveTo(padDraw[0], padDraw[1]); c.lineTo(p[0], p[1]); c.stroke(); padDraw = p; padPts.push(p); });
pad.addEventListener('pointerup', () => (padDraw = null));
$('signClear').onclick = padClear;
$('signOk').onclick = () => {
  if (!padPts.length) { toast('서명을 그려 주세요'); return; }
  let x0 = 1e9, y0 = 1e9, x1 = 0, y1 = 0;
  padPts.forEach(([x, y]) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); });
  const m = 8; x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(pad.width, x1 + m); y1 = Math.min(pad.height, y1 + m);
  const c = document.createElement('canvas'); c.width = x1 - x0; c.height = y1 - y0;
  c.getContext('2d').drawImage(pad, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
  $('signModal').hidden = true; addImageAnn(c, c.width, c.height);
};

/* ───────── 저장 ───────── */
const OV_TYPE = 'image/png';
async function buildBytes() {
  const doc = await PDFDocument.load(S.bytes);
  const pages = doc.getPages();
  for (let i = 0; i < S.anns.length; i++) {
    const list = S.anns[i]; if (!list || !list.length) continue;
    const P = S.pages[i], page = pages[i];
    const k = Math.min(3, 4096 / Math.max(P.w, P.h));
    const c = document.createElement('canvas'); c.width = Math.ceil(P.w * k); c.height = Math.ceil(P.h * k);
    const ctx = c.getContext('2d'); list.forEach((a) => drawAnn(ctx, a, k));
    const blob = await new Promise((r) => c.toBlob(r, OV_TYPE));
    const img = await doc.embedPng(new Uint8Array(await blob.arrayBuffer()));
    const rot = ((page.getRotation().angle % 360) + 360) % 360, cb = page.getCropBox();
    const pos = { 0: [cb.x, cb.y], 90: [cb.x + P.h, cb.y], 180: [cb.x + P.w, cb.y + P.h], 270: [cb.x, cb.y + P.w] }[rot];
    page.drawImage(img, { x: pos[0], y: pos[1], width: P.w, height: P.h, rotate: degrees(rot) });
  }
  return await doc.save();
}
async function exportFile() {
  const bytes = await buildBytes();
  return new File([bytes], `${baseName()}_edited.pdf`, { type: 'application/pdf' });
}
$('btnSave').onclick = () => {
  $('saveShare').hidden = !(navigator.canShare && navigator.canShare({ files: [new File([], 'a.pdf', { type: 'application/pdf' })] }));
  $('saveSheet').hidden = false;
};
$('saveDownload').onclick = async () => {
  $('saveSheet').hidden = true; busy('PDF 만드는 중…');
  try {
    const f = await exportFile(); const url = URL.createObjectURL(f);
    const a = document.createElement('a'); a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    S.dirty = false; toast('저장했습니다: ' + f.name);
  } catch (e) { alert('저장 실패: ' + (e.message || e)); } finally { idle(); }
};
$('saveShare').onclick = async () => {
  $('saveSheet').hidden = true; busy('PDF 만드는 중…');
  try { const f = await exportFile(); idle(); await navigator.share({ files: [f], title: f.name }); S.dirty = false; }
  catch (e) { if (e.name !== 'AbortError') alert('공유 실패: ' + (e.message || e)); } finally { idle(); }
};

/* ───────── 페이지 관리 ───────── */
async function pageOp(fn, msg) {
  busy(msg || '처리 중…');
  try {
    const prev = { kind: 'doc', bytes: S.bytes, anns: cloneAnns() };
    const base = hasAnns() ? await buildBytes() : S.bytes;
    const doc = await PDFDocument.load(base);
    await fn(doc);
    const nb = await doc.save();
    S.undo.push(prev); S.dirty = true; S.anns = []; S.sel = null;
    await loadDoc(nb);
    S.cur = clamp(S.cur, 0, S.pages.length - 1);
    updateUI(); await buildGrid();
  } catch (e) { alert('실패: ' + (e.message || e)); } finally { idle(); }
}
async function openPages() { $('pagesModal').hidden = false; await buildGrid(); }
async function buildGrid() {
  const g = $('pgrid'); g.innerHTML = '';
  const n = S.pages.length;
  for (let i = 0; i < n; i++) {
    const card = document.createElement('div'); card.className = 'card' + (i === S.cur ? ' on' : '');
    card.innerHTML = `<div class="th"></div><div class="no">${i + 1} / ${n}</div>
      <div class="ca"><button data-a="l" title="왼쪽으로 회전">⟲</button><button data-a="r" title="오른쪽으로 회전">⟳</button>
      <button data-a="u" title="앞으로">◀</button><button data-a="d" title="뒤로">▶</button><button data-a="x" title="삭제">🗑</button></div>`;
    card.querySelector('.th').onclick = () => { S.cur = i; g.querySelectorAll('.card').forEach((c, k) => c.classList.toggle('on', k === i)); };
    card.querySelector('.ca').onclick = (e) => { const a = e.target.closest('button'); if (a) cardAction(a.dataset.a, i); };
    g.appendChild(card);
    drawThumb(i, card.querySelector('.th'));
  }
}
async function drawThumb(i, host) {
  const P = S.pages[i]; if (!P) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2), s = (140 / Math.max(P.w, 1)) * dpr * 1.2;
  const vp = P.proxy.getViewport({ scale: Math.min(s, 300 / P.h * dpr) });
  const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  c.style.width = c.width / dpr + 'px'; c.style.height = c.height / dpr + 'px';
  try { await P.proxy.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; host.appendChild(c); } catch (_) {}
}
function cardAction(a, i) {
  S.cur = i;
  const n = S.pages.length;
  if (a === 'l' || a === 'r') return pageOp(async (d) => { const p = d.getPage(i); p.setRotation(degrees((p.getRotation().angle + (a === 'r' ? 90 : 270)) % 360)); }, '회전 중…');
  if (a === 'x') { if (n < 2) return toast('마지막 페이지는 삭제할 수 없습니다'); if (!confirm(`${i + 1}페이지를 삭제할까요?`)) return; return pageOp(async (d) => d.removePage(i), '삭제 중…').then(() => (S.cur = Math.min(i, S.pages.length - 1))); }
  if (a === 'u' || a === 'd') {
    const j = a === 'u' ? i - 1 : i + 1; if (j < 0 || j >= n) return;
    return pageOp(async (d) => { const p = d.getPage(i); d.removePage(i); d.insertPage(j, p); }, '이동 중…').then(() => (S.cur = j));
  }
}
$('pmBlank').onclick = () => {
  const i = S.cur;
  pageOp(async (d) => { const sz = d.getPage(i).getSize(); d.insertPage(i + 1, [sz.width || 595.28, sz.height || 841.89]); }, '추가 중…').then(() => (S.cur = i + 1));
};
$('pmMerge').onclick = () => $('fileMerge').click();
$('fileMerge').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const bytes = await readFile(f), i = S.cur;
  let cnt = 0;
  await pageOp(async (d) => {
    let src; try { src = await PDFDocument.load(bytes); } catch (er) { throw new Error('삽입할 PDF를 읽을 수 없습니다 (암호화/손상).'); }
    const pgs = await d.copyPages(src, src.getPageIndices()); cnt = pgs.length;
    pgs.forEach((p, k) => d.insertPage(i + 1 + k, p));
  }, 'PDF 합치는 중…');
  if (cnt) { S.cur = i + 1; toast(`${cnt}페이지를 삽입했습니다`); }
};
$('pmUndo').onclick = undo;
$('pmClose').onclick = () => {
  $('pagesModal').hidden = true;
  const P = S.pages[S.cur]; if (P) P.wrap.scrollIntoView({ block: 'start' });
};
$('btnPages').onclick = openPages;

/* ───────── 공통 이벤트 ───────── */
$('btnOpen').onclick = $('btnOpen2').onclick = () => $('fileOpen').click();
$('fileOpen').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; openFile(f); };
$('btnUndo').onclick = undo;
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => b.closest('.modal').hidden = true));
document.querySelectorAll('.modal:not(.full)').forEach((m) => m.addEventListener('pointerdown', (e) => { if (e.target === m) m.hidden = true; }));
['dragenter', 'dragover'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.remove('dragover'); }));
window.addEventListener('drop', (e) => { const f = [...e.dataTransfer.files].find((x) => /pdf$/i.test(x.type) || /\.pdf$/i.test(x.name)); if (f) openFile(f); });
window.addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); } if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel && document.activeElement === document.body) $('btnDel').click(); });

/* ───────── 시작 / 서비스워커 ───────── */
buildTools(); applyToolUI(); updateUI();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(() => { $('offlineState').textContent = '✅ 오프라인 사용 준비 완료'; }).catch(() => { $('offlineState').textContent = '오프라인 캐시를 만들지 못했습니다'; });
} else $('offlineState').textContent = window.SINGLE ? '🔒 이 파일 하나로 동작 · 네트워크 사용 안 함' : 'HTTPS(또는 localhost)로 열면 오프라인 설치가 가능합니다';
window.__S = S; // 디버그/테스트용
