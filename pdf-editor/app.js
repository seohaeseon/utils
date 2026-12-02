'use strict';
/*
 * 오프라인 PDF 편집기
 *  - 렌더링: pdf.js 6.5.438 (legacy build), 저장/페이지 편집: pdf-lib 1.17.1
 *  - 모든 처리는 기기 안에서만. 단일 HTML 배포본은 CSP로 네트워크 접속 자체가 차단됨.
 */

const { PDFDocument, degrees } = PDFLib;
const SINGLE = !!document.getElementById('src-assets');   // 단일 파일 배포본 여부
const NATIVE = typeof window.AndroidBridge === 'object' && window.AndroidBridge !== null;   // Android 앱 안에서 실행 중
let pdfjsLib = null;

const FONT = '"Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic","Noto Sans CJK KR",sans-serif';
const $ = (id) => document.getElementById(id);
const PALETTE = ['#000000', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#ffffff'];
const RANGES = { pen: [1, 20, '굵기'], hl: [6, 40, '굵기'], shape: [1, 16, '굵기'], text: [8, 96, '글자 크기'] };
const TOOLS = [
  ['hand', '✋', '보기'], ['select', '👆', '선택'], ['pen', '✏️', '펜'], ['hl', '🖍️', '형광펜'],
  ['text', '🅣', '텍스트'], ['shape', '▭', '도형'], ['cover', '⬜', '가리기'], ['erase', '🧽', '지우개'],
  ['image', '🖼️', '이미지'], ['sign', '✍️', '서명'],
];
const MAX_CANVAS_AREA = 16777216;   // iOS Safari 캔버스 한계(4096²)
const MAX_CANVAS_SIDE = 16384;
const PT_PER_MM = 72 / 25.4;
const PAPER = { a4: [595.28, 841.89], letter: [612, 792] };

const S = {
  bytes: null, origBytes: null, name: 'document.pdf', pdf: null,
  pages: [], anns: [], undo: [],
  tool: 'hand',
  col: { pen: '#e53935', hl: '#fdd835', shape: '#e53935', text: '#000000' },
  siz: { pen: 3, hl: 18, shape: 3, text: 20 },
  zoomMul: 1, fit: 1, cur: 0, sel: null, dirty: false, G: null, ptrs: new Set(), obs: null,
  psel: new Set(),
};

/* ═════════ pdf.js 초기화 (로컬 자산만 사용) ═════════ */
let ASSETS = null;
function b64ToBytes(b64) {
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
class LocalBinaryDataFactory {
  constructor() {}
  async fetch({ kind, filename }) {
    const dir = { cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/' }[kind];
    if (!dir || /[\\/]|\.\./.test(filename)) throw new Error('잘못된 자산 요청');
    const key = dir + filename;
    if (SINGLE) {
      if (!ASSETS) ASSETS = JSON.parse($('src-assets').textContent);
      if (!Object.prototype.hasOwnProperty.call(ASSETS, key)) throw new Error('자산 없음: ' + key);
      return b64ToBytes(ASSETS[key]);
    }
    const r = await fetch('lib/' + key);
    if (!r.ok) throw new Error('자산 없음: ' + key);
    return new Uint8Array(await r.arrayBuffer());
  }
}
const pdfReady = (async () => {
  pdfjsLib = await import(SINGLE ? window.__SRC.pdfjs : './lib/pdf.min.mjs');
  if (SINGLE) {
    // file:// 은 출처가 'null' 이라 모듈 워커가 막힘 → 빌드 시 classic으로 변환한 워커를 직접 만들어 넘김
    pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(window.__SRC.worker);
  } else pdfjsLib.GlobalWorkerOptions.workerSrc = './lib/pdf.worker.min.mjs';
})();
function pdfParams(bytes) {
  return {
    data: bytes.slice(),
    BinaryDataFactory: LocalBinaryDataFactory, useWorkerFetch: false,
    cMapUrl: 'cmaps/', cMapPacked: true, standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/',
    isEvalSupported: false, enableXfa: false, disableWorkerRendering: true,
  };
}
async function openPdfjs(bytes) { await pdfReady; return pdfjsLib.getDocument(pdfParams(bytes)).promise; }
const closePdf = async (d) => { try { await (d.loadingTask || d).destroy(); } catch (_) {} };
const annMode = () => pdfjsLib.AnnotationMode.ENABLE;   // 양식 값·주석 외형까지 그대로 그림

/* ═════════ 공용 유틸 ═════════ */
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
function busy(msg) { $('busyMsg').textContent = msg || '처리 중…'; $('busy').hidden = false; }
function idle() { $('busy').hidden = true; }
const tick = () => new Promise((r) => setTimeout(r, 0));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const hasAnns = () => S.anns.some((l) => l && l.length);
const cloneAnns = () => S.anns.map((l) => (l ? l.map((a) => ({ ...a })) : l));
const baseName = () => S.name.replace(/\.pdf$/i, '');
const pad3 = (n) => String(n).padStart(3, '0');
function readFile(file) {
  return new Promise((res, rej) => {
    const r = new FileReader(); r.onload = () => res(new Uint8Array(r.result)); r.onerror = () => rej(r.error);
    r.readAsArrayBuffer(file);
  });
}
function safeName(n, ext) {
  n = String(n || '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, '_').trim().replace(/^\.+/, '');
  if (!n) n = 'document';
  if (ext && !n.toLowerCase().endsWith(ext)) n += ext;
  return n.slice(0, 180);
}
/* Android 앱: 네이티브 저장/인쇄 브리지로 바이트 전달 (조각 단위 base64) */
const nativeWaits = new Map(); let nativeSeq = 0;
window.__nativeDone = (id, ok, info) => { const w = nativeWaits.get(id); if (w) { nativeWaits.delete(id); w({ ok, info }); } };
async function toNative(data, name, type, action) {
  const u8 = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
  const B = window.AndroidBridge, id = B.begin(name, type || 'application/octet-stream');
  if (id < 0) throw new Error('임시 파일을 만들 수 없습니다');
  B.setName(id, name);
  const CH = 3 * 256 * 1024;
  for (let o = 0; o < u8.length; o += CH) {
    const part = u8.subarray(o, o + CH); let bin = '';
    for (let i = 0; i < part.length; i += 0x8000) bin += String.fromCharCode.apply(null, part.subarray(i, i + 0x8000));
    if (!B.append(id, btoa(bin))) throw new Error('임시 파일 쓰기 실패 (저장 공간 부족?)');
    if ((o / CH) % 8 === 7) await tick();
  }
  const done = new Promise((r) => nativeWaits.set(id, r));
  action === 'print' ? B.print(id, name) : B.save(id);
  return done;
}
async function download(data, name, type) {
  if (NATIVE) {
    idle();
    const r = await toNative(data, name, type, 'save');
    if (!r.ok) throw Object.assign(new Error('저장을 취소했습니다'), { cancelled: true });
    return;
  }
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}
async function loadPdfLib(bytes, label) {
  try { return await PDFDocument.load(bytes, { updateMetadata: false }); }
  catch (e) {
    if (/encrypt/i.test((e && (e.message || e.name)) || '')) throw new Error(`${label || 'PDF'}: 암호로 보호된 PDF는 처리할 수 없습니다. 암호를 해제한 파일을 사용해 주세요.`);
    throw new Error(`${label || 'PDF'}: 읽을 수 없는 PDF입니다 (손상되었거나 PDF가 아님).`);
  }
}

/* 페이지 범위 파서: "1-3, 5, 8-", "-2", "7-5"(역순) */
function parseRange(str, n) {
  str = String(str || '').trim();
  if (!str) return [...Array(n).keys()];
  const out = [];
  for (let part of str.split(',')) {
    part = part.trim(); if (!part) continue;
    const m = part.match(/^(\d*)\s*[-~]\s*(\d*)$/);
    let a, b;
    if (m) { a = m[1] ? +m[1] : 1; b = m[2] ? +m[2] : n; }
    else if (/^\d+$/.test(part)) a = b = +part;
    else throw new Error(`페이지 범위를 이해할 수 없습니다: "${part}"`);
    if (a < 1 || b < 1 || a > n || b > n) throw new Error(`페이지 번호는 1~${n} 사이여야 합니다: "${part}"`);
    const st = a <= b ? 1 : -1;
    for (let p = a; p !== b + st; p += st) out.push(p - 1);
  }
  if (!out.length) throw new Error('페이지를 하나 이상 지정해 주세요.');
  return out;
}
function seqText(g) {   // 입력 순서 유지: [2,0,1] → "3_1-2"
  const out = [];
  for (let i = 0; i < g.length; i++) { let j = i; while (j + 1 < g.length && g[j + 1] === g[j] + 1) j++; out.push(i === j ? `${g[i] + 1}` : `${g[i] + 1}-${g[j] + 1}`); i = j; }
  return out.join('_');
}
function rangeText(idx) {   // [0,1,2,4] → "1-3, 5"
  const s = [...idx].sort((a, b) => a - b), out = [];
  for (let i = 0; i < s.length; i++) {
    let j = i; while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(i === j ? `${s[i] + 1}` : `${s[i] + 1}-${s[j] + 1}`); i = j;
  }
  return out.join(', ');
}

/* CRC32 + 무압축 ZIP (외부 라이브러리 없이) */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8, crc = 0) { let c = ~crc >>> 0; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return ~c >>> 0; }
function makeZip(files) {   // files: [{name, data:Uint8Array}]
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  const now = new Date(), dt = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff,
    dd = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  for (const f of files) {
    const nm = enc.encode(f.name), crc = crc32(f.data), sz = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, dt, true); h.setUint16(12, dd, true); h.setUint32(14, crc, true); h.setUint32(18, sz, true); h.setUint32(22, sz, true);
    h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), nm, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, dt, true); c.setUint16(14, dd, true); c.setUint32(16, crc, true); c.setUint32(20, sz, true); c.setUint32(24, sz, true);
    c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), nm);
    off += 30 + nm.length + sz;
  }
  const csz = central.reduce((s, p) => s + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, csz, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/zip' });
}
async function saveMany(files, zipName, type) {
  if (files.length === 1) { await download(files[0].data, files[0].name, type); return files[0].name; }
  await download(makeZip(files), zipName, 'application/zip'); return zipName;
}
const cancelled = (e) => e && e.cancelled;

/* 이미지 DPI 메타데이터 기록 (PNG pHYs / JPEG JFIF) */
function pngSetDpi(u8, dpi) {
  const ppm = Math.round(dpi / 0.0254);
  const chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9); chunk.set([0x70, 0x48, 0x59, 0x73], 4); dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
  dv.setUint32(17, crc32(chunk.subarray(4, 17)));
  // IHDR(8+25=33) 바로 뒤에 삽입, 기존 pHYs가 있으면 제거
  let p = 8; const parts = [u8.subarray(0, 33), chunk]; p = 33;
  while (p < u8.length) {
    const len = new DataView(u8.buffer, u8.byteOffset + p).getUint32(0), type = String.fromCharCode(...u8.subarray(p + 4, p + 8));
    const end = p + 12 + len; if (type !== 'pHYs') parts.push(u8.subarray(p, end)); p = end;
  }
  const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}
function jpegSetDpi(u8, dpi) {
  const d = Math.min(65535, Math.round(dpi));
  if (u8[2] === 0xff && u8[3] === 0xe0 && String.fromCharCode(...u8.subarray(6, 11)) === 'JFIF\0') {
    const out = u8.slice(); out[13] = 1; out[14] = d >> 8; out[15] = d & 255; out[16] = d >> 8; out[17] = d & 255; return out;
  }
  const app0 = new Uint8Array([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1, d >> 8, d & 255, d >> 8, d & 255, 0, 0]);
  const out = new Uint8Array(u8.length + app0.length); out.set(u8.subarray(0, 2)); out.set(app0, 2); out.set(u8.subarray(2), 2 + app0.length);
  return out;
}

/* ═════════ 주석 그리기 / 도형 계산 ═════════ */
const mctx = document.createElement('canvas').getContext('2d');
function measureText(a) {
  mctx.font = `${a.size}px ${FONT}`;
  const lines = a.text.split('\n'), lh = a.size * 1.25;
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
      for (let i = 1; i < p.length - 1; i++) ctx.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
      const l = p[p.length - 1]; ctx.lineTo(l[0], l[1]); ctx.stroke();
    }
  } else if (a.t === 'rect') {
    if (a.fill) { ctx.fillStyle = a.fill; ctx.fillRect(a.x, a.y, a.w, a.h); }
    else { ctx.strokeStyle = a.color; ctx.lineWidth = a.sw; ctx.lineJoin = 'round'; ctx.strokeRect(a.x, a.y, a.w, a.h); }
  } else if (a.t === 'text') {
    const m = measureText(a);
    ctx.fillStyle = a.color; ctx.font = `${a.size}px ${FONT}`; ctx.textBaseline = 'top';
    m.lines.forEach((l, i) => ctx.fillText(l, a.x, a.y + i * m.lh));
  } else if (a.t === 'img') ctx.drawImage(a.src, a.x, a.y, a.w, a.h);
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
  const t = clamp(l ? ((px - ax) * dx + (py - ay) * dy) / l : 0, 0, 1);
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
  const tol = 8 / zoomPx(), l = S.anns[i] || [];
  for (let k = l.length - 1; k >= 0; k--) if (hit(l[k], x, y, tol)) return l[k];
  return null;
}
function moveAnn(a, dx, dy) { if (a.t === 'path') a.pts = a.pts.map(([x, y]) => [x + dx, y + dy]); else { a.x += dx; a.y += dy; } }

/* ═════════ 실행 취소 ═════════ */
function pushUndo() {
  S.undo.push({ kind: 'ann', anns: cloneAnns() });
  if (S.undo.length > 40) S.undo.shift();
  S.dirty = true; updateUI();
}
async function undo() {
  const e = S.undo.pop(); if (!e) return;
  S.sel = null;
  if (e.kind === 'ann') { S.anns = e.anns; redrawAll(); }
  else {
    busy('되돌리는 중…');
    try { await loadDoc(e.bytes, true); S.anns = e.anns; redrawAll(); } finally { idle(); }
    if (!$('pagesModal').hidden) { S.psel.clear(); buildGrid(); }
  }
  updateUI();
}

/* ═════════ 문서 열기 / 렌더링 ═════════ */
async function openBytes(bytes, name) {
  S.name = name; S.undo = []; S.anns = []; S.sel = null; S.dirty = false; S.zoomMul = 1; S.cur = 0; S.psel.clear();
  S.origBytes = bytes;
  await loadDoc(bytes);
  $('title').textContent = S.name;
  $('empty').hidden = true; $('pageInd').hidden = false; $('zoomBox').hidden = false;
  $('scroller').scrollTo(0, 0);
}
async function openFile(file) {
  if (!file) return;
  if (S.dirty && !confirm('저장하지 않은 변경 사항이 있습니다. 새 파일을 열까요?')) return;
  busy('PDF 여는 중…');
  try {
    const bytes = await readFile(file);
    await loadPdfLib(bytes, file.name);
    await openBytes(bytes, file.name || 'document.pdf');
  } catch (e) { alert(e.message || e); }
  finally { idle(); updateUI(); }
}
async function loadDoc(bytes, keepScroll) {
  const sc = $('scroller'), st = sc.scrollTop, sl = sc.scrollLeft;
  await teardown();
  S.bytes = bytes;
  S.pdf = await openPdfjs(bytes);
  const host = $('pages'); host.innerHTML = '';
  S.pages = [];
  for (let i = 0; i < S.pdf.numPages; i++) {
    const proxy = await S.pdf.getPage(i + 1), vp = proxy.getViewport({ scale: 1 });
    const wrap = document.createElement('div'); wrap.className = 'page';
    const pn = document.createElement('span'); pn.className = 'pn'; pn.textContent = i + 1;
    wrap.appendChild(pn); host.appendChild(wrap);
    wrap.dataset.i = i; wireWrap(i, wrap);
    S.pages.push({ proxy, w: vp.width, h: vp.height, wrap, canvas: null, ov: null, task: null, drawn: 0, vis: false });
  }
  while (S.anns.length < S.pages.length) S.anns.push([]);
  S.anns.length = S.pages.length;
  fitWidth(false); layout();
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
async function teardown() {
  if (S.obs) { S.obs.disconnect(); S.obs = null; }
  S.pages.forEach((P) => P.task && P.task.cancel());
  if (S.pdf) { const d = S.pdf; S.pdf = null; await closePdf(d); }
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
  S.pages.forEach((P, i) => { P.wrap.style.width = P.w * z + 'px'; P.wrap.style.height = P.h * z + 'px'; if (P.vis) renderPage(i); });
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
  const task = P.proxy.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp, annotationMode: annMode() });
  P.task = task;
  try { await task.promise; } catch (e) { if (e && e.name === 'RenderingCancelledException') return; console.error(e); return; }
  if (P.task !== task) return;
  P.task = null; P.drawn = scale;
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
  const ctx = P.ov.getContext('2d'), k = P.ov.width / P.w;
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

/* ═════════ 스크롤 / 줌 ═════════ */
function updateInd() {
  if (!S.pages.length) return;
  const sc = $('scroller'), mid = sc.scrollTop + sc.clientHeight / 2;
  let best = 0, bd = 1e12;
  S.pages.forEach((P, i) => { const d = Math.abs(P.wrap.offsetTop + P.wrap.offsetHeight / 2 - mid); if (d < bd) { bd = d; best = i; } });
  S.cur = best; $('pageInd').textContent = `${best + 1} / ${S.pages.length}`;
}
$('scroller').addEventListener('scroll', () => requestAnimationFrame(updateInd), { passive: true });
function setZoom(mul, cx, cy) {
  mul = clamp(mul, 0.4, 6);
  const sc = $('scroller'), r = mul / S.zoomMul;
  cx = cx ?? sc.clientWidth / 2; cy = cy ?? sc.clientHeight / 2;
  const px = sc.scrollLeft + cx, py = sc.scrollTop + cy;
  S.zoomMul = mul; layout();
  sc.scrollLeft = px * r - cx; sc.scrollTop = py * r - cy; updateInd();
}
$('zIn').onclick = () => setZoom(S.zoomMul * 1.25);
$('zOut').onclick = () => setZoom(S.zoomMul / 1.25);
$('zFit').onclick = () => { fitWidth(); layout(); updateInd(); };
window.addEventListener('resize', () => { if (S.pages.length) { fitWidth(false); layout(); } });
$('scroller').addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); setZoom(S.zoomMul * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.offsetX, e.offsetY); } }, { passive: false });
(function pinch() {
  const sc = $('scroller'), host = $('pages'); let g = null;
  const info = (t) => { const a = t[0], b = t[1], r = sc.getBoundingClientRect(); return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), cx: (a.clientX + b.clientX) / 2 - r.left, cy: (a.clientY + b.clientY) / 2 - r.top }; };
  sc.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2 && S.pages.length) {
      const i = info(e.touches);
      g = { d0: i.d, c0: i, mul0: S.zoomMul, s: 1, cx: i.cx, cy: i.cy, sl: sc.scrollLeft, st: sc.scrollTop };
      S.G = null; S.ptrs.clear(); redrawAll();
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
    host.style.transform = '';
    const px = g.sl + g.c0.cx, py = g.st + g.c0.cy, s = g.s, cx = g.cx, cy = g.cy;
    S.zoomMul = g.mul0 * s; g = null; layout();
    sc.scrollLeft = px * s - cx; sc.scrollTop = py * s - cy; updateInd();
  };
  sc.addEventListener('touchend', end); sc.addEventListener('touchcancel', end);
})();

/* ═════════ 도구 UI ═════════ */
function buildTools() {
  const nav = $('tools');
  TOOLS.forEach(([id, ic, lb]) => {
    const b = document.createElement('button'); b.className = 'tool'; b.dataset.tool = id;
    const s1 = document.createElement('span'); s1.textContent = ic; const s2 = document.createElement('small'); s2.textContent = lb;
    b.append(s1, s2); b.onclick = () => setTool(id); nav.appendChild(b);
  });
  PALETTE.forEach((c) => { const b = document.createElement('button'); b.className = 'sw'; b.style.background = c; b.dataset.c = c; b.onclick = () => setColor(c); $('swatches').appendChild(b); });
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
  const [mn, mx, lb] = RANGES[key], a = sel && sel.a, sz = $('size');
  sz.min = mn; sz.max = mx; $('sizeLabel').textContent = lb;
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

/* ═════════ 포인터 입력(그리기/선택) ═════════ */
function wireWrap(i, wrap) {
  wrap.addEventListener('pointerdown', (e) => onDown(e, i));
  wrap.addEventListener('pointermove', (e) => onMove(e, i));
  wrap.addEventListener('pointerup', (e) => onUp(e, i));
  wrap.addEventListener('pointercancel', () => { S.ptrs.clear(); if (S.G) { S.G = null; redrawPage(i); } });
}
function pt(e, i) { const P = S.pages[i], r = P.wrap.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * P.w, ((e.clientY - r.top) / r.height) * P.h]; }
function onDown(e, i) {
  if (S.tool === 'hand' || (e.pointerType === 'mouse' && e.button !== 0)) return;
  S.ptrs.add(e.pointerId);
  if (S.ptrs.size > 1) { S.G = null; redrawPage(i); return; }
  e.preventDefault();
  try { S.pages[i].wrap.setPointerCapture(e.pointerId); } catch (_) {}
  const [x, y] = pt(e, i), z = zoomPx(), t = S.tool;
  S.cur = i;
  if (t === 'pen' || t === 'hl') S.G = { i, kind: 'draw', ann: { t: 'path', pts: [[x, y]], color: S.col[t], w: S.siz[t], alpha: t === 'hl' ? 0.35 : 1 } };
  else if (t === 'shape' || t === 'cover') {
    const ann = t === 'cover' ? { t: 'rect', x, y, w: 0, h: 0, fill: '#ffffff' } : { t: 'rect', x, y, w: 0, h: 0, color: S.col.shape, sw: S.siz.shape };
    S.G = { i, kind: 'rect', ann, x0: x, y0: y };
  } else if (t === 'text') S.G = { i, kind: 'tap', x, y, moved: false };
  else if (t === 'erase') { S.G = { i, kind: 'erase', snap: false }; eraseAt(i, x, y); }
  else if (t === 'select') {
    const sel = S.sel && S.sel.i === i ? S.sel.a : null;
    if (sel && sel.t !== 'path') {
      const b = bbox(sel);
      if (Math.hypot(x - (b.x + b.w), y - (b.y + b.h)) <= 18 / z) { S.G = { i, kind: 'resize', a: sel, snap: false, b, size0: sel.size }; return; }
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
  } else if (G.kind === 'tap') { if (Math.hypot(x - G.x, y - G.y) * zoomPx() > 8) G.moved = true; }
  else if (G.kind === 'erase') eraseAt(i, x, y);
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
    const h = topHit(i, G.x, G.y);
    if (h && h.t === 'text') { S.sel = { i, a: h }; openText(i, h); } else openText(i, null, G.x, G.y);
    return;
  }
  redrawPage(i); updateUI();
}

/* ═════════ 텍스트 / 이미지 / 서명 주석 ═════════ */
let textCtx = null;
function openText(i, ann, x, y) {
  textCtx = { i, ann, x, y }; $('textInput').value = ann ? ann.text : '';
  $('textModal').hidden = false; setTimeout(() => $('textInput').focus(), 50);
}
$('textOk').onclick = () => {
  const v = $('textInput').value.replace(/\s+$/, ''), c = textCtx; $('textModal').hidden = true; if (!c) return;
  if (c.ann) { if (v) { pushUndo(); c.ann.text = v; } }
  else if (v) { pushUndo(); S.anns[c.i].push({ t: 'text', x: c.x, y: c.y, text: v, size: S.siz.text, color: S.col.text }); }
  redrawPage(c.i); updateUI();
};
function addImageAnn(src, w, h) {
  const i = S.cur, P = S.pages[i], tw = Math.min(P.w * 0.4, w), th = tw * (h / w);
  pushUndo();
  const a = { t: 'img', src, x: (P.w - tw) / 2, y: (P.h - th) / 2, w: tw, h: th };
  S.anns[i].push(a); S.tool = 'select'; S.sel = { i, a };
  applyToolUI(); redrawAll(); updateUI();
  toast('끌어서 이동, 오른쪽 아래 점으로 크기 조절');
}
$('fileImg').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const bmp = await createImageBitmap(f);
    const m = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * m); c.height = Math.round(bmp.height * m);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close && bmp.close();
    addImageAnn(c, c.width, c.height);
  } catch (_) { toast('이 이미지 형식은 열 수 없습니다'); }
};
const pad = $('signPad'); let padDraw = null, padPts = [];
function openSign() { $('signModal').hidden = false; padClear(); }
function padClear() { pad.getContext('2d').clearRect(0, 0, pad.width, pad.height); padPts = []; }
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
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(x1 - x0)); c.height = Math.max(1, Math.round(y1 - y0));
  c.getContext('2d').drawImage(pad, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
  $('signModal').hidden = true; addImageAnn(c, c.width, c.height);
};

/* ═════════ PDF 바이트 생성 ═════════ */
/* 주석을 페이지에 합성한 PDF. 주석이 없으면 현재 바이트 그대로(원본이면 원본과 100% 동일). */
async function buildBytes(withAnns = true) {
  if (!withAnns || !hasAnns()) return S.bytes;
  const doc = await loadPdfLib(S.bytes), pages = doc.getPages();
  for (let i = 0; i < S.anns.length; i++) {
    const list = S.anns[i]; if (!list || !list.length) continue;
    const P = S.pages[i], page = pages[i];
    const k = Math.min(4, 6000 / Math.max(P.w, P.h), Math.sqrt(MAX_CANVAS_AREA / (P.w * P.h)));
    const c = document.createElement('canvas'); c.width = Math.round(P.w * k); c.height = Math.round(P.h * k);
    const ctx = c.getContext('2d'); list.forEach((a) => drawAnn(ctx, a, k));
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const img = await doc.embedPng(new Uint8Array(await blob.arrayBuffer()));
    c.width = c.height = 0;
    const rot = ((page.getRotation().angle % 360) + 360) % 360, cb = page.getCropBox();
    const pos = { 0: [cb.x, cb.y], 90: [cb.x + P.h, cb.y], 180: [cb.x + P.w, cb.y + P.h], 270: [cb.x, cb.y + P.w] }[rot] || [cb.x, cb.y];
    page.drawImage(img, { x: pos[0], y: pos[1], width: P.w, height: P.h, rotate: degrees(rot) });
  }
  return await doc.save();
}
async function subsetPdf(srcDoc, idx) {
  const out = await PDFDocument.create();
  const pages = await out.copyPages(srcDoc, idx);
  pages.forEach((p) => out.addPage(p));
  const t = srcDoc.getTitle && srcDoc.getTitle(); if (t) out.setTitle(t);
  return await out.save();
}

/* ═════════ 저장 시트: 사본 저장 ═════════ */
$('btnSave').onclick = () => {
  $('saveName').value = S.dirty || hasAnns() ? `${baseName()}_편집.pdf` : `${baseName()}_사본.pdf`;
  $('saveSheet').hidden = false;
};
$('saveCopy').onclick = async () => {
  const name = safeName($('saveName').value, '.pdf');
  $('saveSheet').hidden = true; busy('PDF 만드는 중…');
  try {
    const bytes = await buildBytes(true);
    await loadPdfLib(bytes, '결과');        // 결과물 무결성 검증(다시 읽히는지)
    await download(bytes, name, 'application/pdf');
    S.dirty = false;
    toast(bytes === S.origBytes ? `원본과 동일한 사본을 저장했습니다: ${name}` : `저장했습니다: ${name}`);
  } catch (e) { if (cancelled(e)) toast(e.message); else alert('저장 실패: ' + (e.message || e)); } finally { idle(); }
};
$('saveImg').onclick = () => { $('saveSheet').hidden = true; openImgExport(''); };
$('saveSplit').onclick = () => { $('saveSheet').hidden = true; openSplit(''); };
$('savePrint').onclick = () => {
  $('saveSheet').hidden = true; $('prRange').value = '';
  $('prDpi').closest('label').hidden = $('prFit').closest('label').hidden = NATIVE;   // 앱은 벡터 인쇄 + 시스템 인쇄 설정 사용
  $('printModal').hidden = false;
};

/* ═════════ PDF → 이미지 ═════════ */
let imgFmt = 'png';
function openImgExport(range) {
  $('imgRange').value = range || ''; $('imgModal').hidden = false; $('imgAnn').checked = true; updImgInfo();
}
$('imgFmt').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return; imgFmt = b.dataset.v;
  $('imgFmt').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  $('imgQBox').hidden = imgFmt !== 'jpeg'; updImgInfo();
};
$('imgQ').oninput = () => ($('imgQv').textContent = $('imgQ').value);
['imgDpi', 'imgRange'].forEach((id) => $(id).addEventListener('input', updImgInfo));
function renderScale(P, dpi) {   // 요청 DPI를 캔버스 한계 안에서 최대한 유지
  let s = dpi / 72;
  const lim = Math.min(Math.sqrt(MAX_CANVAS_AREA / (P.w * P.h)), MAX_CANVAS_SIDE / Math.max(P.w, P.h));
  return { s: Math.min(s, lim), capped: s > lim };
}
function updImgInfo() {
  try {
    const idx = parseRange($('imgRange').value, S.pages.length), P = S.pages[idx[0]], dpi = +$('imgDpi').value;
    const { s, capped } = renderScale(P, dpi);
    $('imgInfo').textContent = `${idx.length}페이지 · 첫 페이지 ${Math.round(P.w * s)}×${Math.round(P.h * s)}px` +
      (capped ? ` (기기 한계로 약 ${Math.floor(s * 72)}dpi로 제한)` : '') + (idx.length > 1 ? ' · ZIP 파일로 저장' : '');
  } catch (e) { $('imgInfo').textContent = e.message; }
}
async function renderPageCanvas(pdf, n, dpi, intent) {
  const page = await pdf.getPage(n + 1), vp1 = page.getViewport({ scale: 1 });
  const { s, capped } = renderScale({ w: vp1.width, h: vp1.height }, dpi);
  const vp = page.getViewport({ scale: s });
  const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvas: c, canvasContext: ctx, viewport: vp, intent: intent || 'display', annotationMode: annMode(), background: '#ffffff' }).promise;
  page.cleanup();
  return { c, dpi: s * 72, capped, w: vp1.width, h: vp1.height };
}
const canvasBlob = (c, type, q) => new Promise((r, j) => c.toBlob((b) => (b ? r(b) : j(new Error('이미지 인코딩 실패(메모리 부족)'))), type, q));
$('imgGo').onclick = async () => {
  let idx; try { idx = parseRange($('imgRange').value, S.pages.length); } catch (e) { alert(e.message); return; }
  const dpi = +$('imgDpi').value, type = imgFmt === 'png' ? 'image/png' : 'image/jpeg', q = +$('imgQ').value / 100, ext = imgFmt === 'png' ? 'png' : 'jpg';
  $('imgModal').hidden = true; busy('이미지 변환 준비…');
  let pdf = null; let cappedAny = false;
  try {
    const bytes = await buildBytes($('imgAnn').checked);
    pdf = bytes === S.bytes ? S.pdf : await openPdfjs(bytes);
    const files = [];
    for (let k = 0; k < idx.length; k++) {
      busy(`이미지 변환 중… ${k + 1} / ${idx.length}`); await tick();
      const r = await renderPageCanvas(pdf, idx[k], dpi);
      cappedAny = cappedAny || r.capped;
      let data = new Uint8Array(await (await canvasBlob(r.c, type, q)).arrayBuffer());
      r.c.width = r.c.height = 0;
      data = ext === 'png' ? pngSetDpi(data, r.dpi) : jpegSetDpi(data, r.dpi);
      files.push({ name: `${safeName(baseName())}_p${pad3(idx[k] + 1)}.${ext}`, data });
    }
    const saved = await saveMany(files, `${safeName(baseName())}_${ext}.zip`, type);
    toast(`저장했습니다: ${saved}` + (cappedAny ? ' (일부 페이지는 기기 한계로 해상도 제한)' : ''), 4000);
  } catch (e) { if (cancelled(e)) toast(e.message); else alert('변환 실패: ' + (e.message || e)); }
  finally { if (pdf && pdf !== S.pdf) await closePdf(pdf); idle(); }
};

/* ═════════ 분할 / 추출 ═════════ */
function openSplit(range) {
  $('spRange').value = range || ''; $('splitModal').hidden = false; updSplit();
}
document.querySelectorAll('input[name=sm]').forEach((r) => (r.onchange = updSplit));
['spRange', 'spN'].forEach((id) => $(id).addEventListener('input', updSplit));
const splitMode = () => document.querySelector('input[name=sm]:checked').value;
function splitGroups() {
  const n = S.pages.length, m = splitMode();
  if (m === 'extract') return [parseRange($('spRange').value, n)];
  if (m === 'groups') {
    const gs = $('spRange').value.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
    if (!gs.length) throw new Error('범위를 입력해 주세요. 예: 1-3; 4-6; 7');
    return gs.map((g) => parseRange(g, n));
  }
  if (m === 'every') {
    const k = Math.floor(+$('spN').value); if (!(k >= 1)) throw new Error('N은 1 이상이어야 합니다.');
    const out = []; for (let i = 0; i < n; i += k) out.push([...Array(Math.min(k, n - i)).keys()].map((x) => x + i)); return out;
  }
  return [...Array(n).keys()].map((i) => [i]);
}
function updSplit() {
  const m = splitMode();
  $('spRangeBox').hidden = !(m === 'extract' || m === 'groups');
  $('spNBox').hidden = m !== 'every';
  $('spRange').placeholder = m === 'groups' ? '예: 1-3; 4-6; 7' : '예: 1-3, 5';
  try { const g = splitGroups(); $('spInfo').textContent = `결과: PDF ${g.length}개 (${g.map((x) => x.length).join(', ')}페이지)` + (g.length > 1 ? ' · ZIP 파일로 저장' : ''); }
  catch (e) { $('spInfo').textContent = e.message; }
}
$('spGo').onclick = async () => {
  let groups; try { groups = splitGroups(); } catch (e) { alert(e.message); return; }
  $('splitModal').hidden = true; busy('분할 준비…');
  try {
    const src = await loadPdfLib(await buildBytes(true));
    const files = [], b = safeName(baseName()), w = String(groups.length).length;
    for (let k = 0; k < groups.length; k++) {
      busy(`PDF 만드는 중… ${k + 1} / ${groups.length}`); await tick();
      const g = groups[k];
      const lbl = seqText(g).length > 60 ? `${g.length}pages` : 'p' + seqText(g);
      const name = groups.length === 1 ? `${b}_${lbl}.pdf` : `${b}_${String(k + 1).padStart(Math.max(2, w), '0')}_${lbl}.pdf`;
      files.push({ name: safeName(name, '.pdf'), data: await subsetPdf(src, g) });
    }
    toast('저장했습니다: ' + await saveMany(files, `${b}_분할.zip`, 'application/pdf'), 4000);
  } catch (e) { if (cancelled(e)) toast(e.message); else alert('분할 실패: ' + (e.message || e)); } finally { idle(); }
};

/* ═════════ 인쇄 ═════════ */
let printUrls = [];
function clearPrint() { printUrls.forEach((u) => URL.revokeObjectURL(u)); printUrls = []; $('printArea').innerHTML = ''; }
window.addEventListener('afterprint', () => setTimeout(clearPrint, 1000));
$('prGo').onclick = async () => {
  let idx; try { idx = parseRange($('prRange').value, S.pages.length); } catch (e) { alert(e.message); return; }
  const dpi = +$('prDpi').value, fit = $('prFit').value === 'fit';
  $('printModal').hidden = true; busy('인쇄 준비…'); clearPrint();
  if (NATIVE) {   // 이미지로 바꾸지 않고 벡터 PDF 그대로 인쇄 → 가장 정밀
    try {
      const src = await loadPdfLib(await buildBytes($('prAnn').checked));
      const bytes = idx.length === S.pages.length && idx.every((v, k) => v === k) ? await src.save() : await subsetPdf(src, idx);
      idle(); await toNative(bytes, `${safeName(baseName())}.pdf`, 'application/pdf', 'print');
    } catch (e) { alert('인쇄 실패: ' + (e.message || e)); } finally { idle(); }
    return;
  }
  let pdf = null;
  try {
    const bytes = await buildBytes($('prAnn').checked);
    pdf = bytes === S.bytes ? S.pdf : await openPdfjs(bytes);
    const area = $('printArea'), loads = [];
    for (let k = 0; k < idx.length; k++) {
      busy(`인쇄 준비 중… ${k + 1} / ${idx.length}`); await tick();
      const r = await renderPageCanvas(pdf, idx[k], dpi, 'print');
      const url = URL.createObjectURL(await canvasBlob(r.c, 'image/png')); printUrls.push(url);
      r.c.width = r.c.height = 0;
      const box = document.createElement('div'); box.className = 'pp' + (fit ? ' fit' : '');
      const img = new Image(); img.alt = ''; img.src = url;
      if (!fit) { img.style.width = (r.w / PT_PER_MM).toFixed(3) + 'mm'; img.style.height = (r.h / PT_PER_MM).toFixed(3) + 'mm'; }
      loads.push(img.decode().catch(() => {}));
      box.appendChild(img); area.appendChild(box);
    }
    await Promise.all(loads);
    idle(); await tick();
    window.print();
  } catch (e) { alert('인쇄 준비 실패: ' + (e.message || e)); clearPrint(); }
  finally { if (pdf && pdf !== S.pdf) await closePdf(pdf); idle(); }
};

/* ═════════ 이미지 → PDF (무손실 삽입) ═════════ */
function jpegInfo(u8) {   // EXIF 방향, JFIF DPI
  let orient = 1, dpi = null, p = 2;
  if (u8[0] !== 0xff || u8[1] !== 0xd8) return null;
  while (p + 4 < u8.length && u8[p] === 0xff) {
    const mk = u8[p + 1], len = (u8[p + 2] << 8) | u8[p + 3];
    if (mk === 0xda || mk === 0xd9) break;
    if (mk === 0xe0 && String.fromCharCode(...u8.subarray(p + 4, p + 9)) === 'JFIF\0') {
      const unit = u8[p + 11], xd = (u8[p + 12] << 8) | u8[p + 13];
      if (xd > 1) dpi = unit === 1 ? xd : unit === 2 ? xd * 2.54 : null;
    }
    if (mk === 0xe1 && String.fromCharCode(...u8.subarray(p + 4, p + 10)) === 'Exif\0\0') {
      const t = p + 10, le = u8[t] === 0x49, dv = new DataView(u8.buffer, u8.byteOffset);
      const r16 = (o) => dv.getUint16(t + o, le), r32 = (o) => dv.getUint32(t + o, le);
      try {
        const ifd = r32(4), n = r16(ifd);
        for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (r16(e) === 0x0112) orient = r16(e + 8); }
      } catch (_) {}
    }
    p += 2 + len;
  }
  return { orient, dpi };
}
function pngDpi(u8) {
  let p = 8;
  while (p + 8 < u8.length) {
    const dv = new DataView(u8.buffer, u8.byteOffset + p), len = dv.getUint32(0), type = String.fromCharCode(...u8.subarray(p + 4, p + 8));
    if (type === 'pHYs' && u8[p + 16] === 1) return dv.getUint32(8) * 0.0254;
    if (type === 'IDAT') break; p += 12 + len;
  }
  return null;
}
async function embedImageFile(doc, file) {
  const u8 = await readFile(file);
  const isJpg = u8[0] === 0xff && u8[1] === 0xd8, isPng = u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47;
  if (isJpg) {
    const info = jpegInfo(u8) || { orient: 1, dpi: null };
    if ([1, 3, 6, 8].includes(info.orient)) {
      try { const img = await doc.embedJpg(u8); return { img, orient: info.orient, dpi: info.dpi }; } catch (_) { /* 아래 재인코딩 */ }
    }
  } else if (isPng) {
    try { const img = await doc.embedPng(u8); return { img, orient: 1, dpi: pngDpi(u8) }; } catch (_) {}
  }
  // 그 외 형식(HEIC/WebP/GIF/BMP, 뒤집힌 EXIF 등): 기기에서 해독 → PNG(무손실)로 삽입
  let bmp;
  try { bmp = await createImageBitmap(new Blob([u8], { type: file.type || '' })); }
  catch (_) { throw new Error(`${file.name}: 이 기기에서 열 수 없는 이미지 형식입니다.`); }
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0); bmp.close && bmp.close();
  const png = new Uint8Array(await (await canvasBlob(c, 'image/png')).arrayBuffer()); c.width = c.height = 0;
  return { img: await doc.embedPng(png), orient: 1, dpi: null };
}
async function addImagePages(doc, files, opts, at) {
  let pos = at ?? doc.getPageCount();
  for (let k = 0; k < files.length; k++) {
    busy(`이미지 삽입 중… ${k + 1} / ${files.length}`); await tick();
    const { img, orient, dpi } = await embedImageFile(doc, files[k]);
    const iw = img.width, ih = img.height, rot = orient === 6 || orient === 8;
    const dispW = rot ? ih : iw, dispH = rot ? iw : ih;   // 화면에 보이는 방향 기준 픽셀
    let pw, ph, dw, dh;
    if (opts.size === 'orig') {
      const pt = 72 / (dpi && dpi >= 30 && dpi <= 4800 ? dpi : 96);
      dw = dispW * pt; dh = dispH * pt; const m = opts.margin * PT_PER_MM;
      pw = dw + 2 * m; ph = dh + 2 * m;
    } else {
      let [aw, ah] = PAPER[opts.size]; if (dispW > dispH) [aw, ah] = [ah, aw];
      pw = aw; ph = ah; const m = opts.margin * PT_PER_MM;
      const sc = Math.min((pw - 2 * m) / dispW, (ph - 2 * m) / dispH); dw = dispW * sc; dh = dispH * sc;
    }
    const page = doc.insertPage(pos++, [pw, ph]);
    const x0 = (pw - dw) / 2, y0 = (ph - dh) / 2;
    // 원본 JPEG 바이트를 그대로 쓰고 EXIF 방향은 좌표 변환으로 처리 → 재압축 손실 없음
    const w = rot ? dh : dw, h = rot ? dw : dh;   // 이미지 자체 축 기준 크기
    if (orient === 3) page.drawImage(img, { x: x0 + dw, y: y0 + dh, width: w, height: h, rotate: degrees(180) });
    else if (orient === 6) page.drawImage(img, { x: x0, y: y0 + dh, width: w, height: h, rotate: degrees(-90) });
    else if (orient === 8) page.drawImage(img, { x: x0 + dw, y: y0, width: w, height: h, rotate: degrees(90) });
    else page.drawImage(img, { x: x0, y: y0, width: w, height: h });
  }
  return pos;
}

/* ═════════ 파일 목록 대화상자 (합치기 / 이미지→PDF) ═════════ */
let LM = null;
function openList(cfg) {
  LM = { ...cfg, files: [] };
  $('lmTitle').textContent = cfg.title; $('lmHint').textContent = cfg.hint || '';
  $('imgOpts').hidden = !cfg.imgOpts; $('lmOk').textContent = cfg.okLabel || '확인';
  renderList(); $('listModal').hidden = false; pickFiles();
}
function pickFiles() { const f = $('fileAny'); f.accept = LM.accept; f.multiple = true; f.click(); }
$('fileAny').onchange = (e) => {
  const fs = [...e.target.files]; e.target.value = ''; if (!LM) return;
  fs.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
  LM.files.push(...fs); renderList();
};
$('lmAdd').onclick = pickFiles;
function fmtSize(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.ceil(n / 1024) + 'KB'; }
function renderList() {
  const ol = $('lmList'); ol.textContent = '';
  LM.files.forEach((f, i) => {
    const li = document.createElement('li');
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = f.name;
    const sz = document.createElement('span'); sz.className = 'sz'; sz.textContent = fmtSize(f.size);
    const mk = (t, fn) => { const b = document.createElement('button'); b.textContent = t; b.onclick = fn; return b; };
    li.append(nm, sz,
      mk('▲', () => { if (i > 0) { [LM.files[i - 1], LM.files[i]] = [LM.files[i], LM.files[i - 1]]; renderList(); } }),
      mk('▼', () => { if (i < LM.files.length - 1) { [LM.files[i + 1], LM.files[i]] = [LM.files[i], LM.files[i + 1]]; renderList(); } }),
      mk('✕', () => { LM.files.splice(i, 1); renderList(); }));
    ol.appendChild(li);
  });
  $('lmOk').disabled = LM.files.length < (LM.min || 1);
}
$('lmOk').onclick = async () => {
  const cfg = LM, files = [...cfg.files];
  if (cfg.replaces && S.dirty && !confirm('지금 열린 문서에 저장하지 않은 변경 사항이 있습니다. 새 문서로 바꿀까요?')) return;
  $('listModal').hidden = true; LM = null;
  try { await cfg.ok(files, { size: $('ipSize').value, margin: +$('ipMargin').value }); }
  catch (e) { idle(); alert(e.message || e); }
};

/* 홈: PDF 합치기 */
$('homeMerge').onclick = () => {
  openList({ replaces: true,
    title: 'PDF 합치기', hint: '위에서부터 순서대로 합쳐집니다. ▲▼로 순서를 바꾸세요.', accept: 'application/pdf,.pdf', min: 1, okLabel: '합치기',
    ok: async (files) => {
      busy('PDF 합치는 중…');
      try {
        const out = await PDFDocument.create();
        for (let k = 0; k < files.length; k++) {
          busy(`PDF 합치는 중… ${k + 1} / ${files.length}`); await tick();
          const src = await loadPdfLib(await readFile(files[k]), files[k].name);
          (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
        }
        const bytes = await out.save();
        await openBytes(bytes, files.length === 1 ? files[0].name : `합본_${files.length}개.pdf`);
        S.dirty = true; toast(`${files.length}개 파일, ${S.pages.length}페이지를 합쳤습니다. 💾 저장을 눌러 저장하세요.`, 4000);
      } finally { idle(); updateUI(); }
    },
  });
};
/* 홈: 이미지 → PDF */
$('homeImg').onclick = () => {
  openList({ replaces: true,
    title: '이미지 → PDF', hint: '한 이미지가 한 페이지가 됩니다. JPG·PNG는 재압축 없이 원본 화질 그대로 들어갑니다.', accept: 'image/*', imgOpts: true, okLabel: 'PDF 만들기',
    ok: async (files, opts) => {
      busy('PDF 만드는 중…');
      try {
        const doc = await PDFDocument.create();
        await addImagePages(doc, files, opts);
        const bytes = await doc.save();
        await openBytes(bytes, safeName(files[0].name.replace(/\.[^.]+$/, ''), '.pdf'));
        S.dirty = true; toast(`${files.length}장의 이미지로 PDF를 만들었습니다. 💾 저장을 눌러 저장하세요.`, 4000);
      } finally { idle(); updateUI(); }
    },
  });
};

/* ═════════ 페이지 관리 ═════════ */
async function pageOp(fn, msg) {
  busy(msg || '처리 중…');
  try {
    const prev = { kind: 'doc', bytes: S.bytes, anns: cloneAnns() };
    const doc = await loadPdfLib(await buildBytes(true));
    const r = await fn(doc);
    if (r === false) return false;
    if (doc.getPageCount() < 1) throw new Error('모든 페이지를 삭제할 수는 없습니다.');
    const nb = await doc.save();
    S.undo.push(prev); S.dirty = true; S.anns = []; S.sel = null; S.psel.clear();
    await loadDoc(nb);
    S.cur = clamp(S.cur, 0, S.pages.length - 1);
    updateUI(); if (!$('pagesModal').hidden) await buildGrid();
    return true;
  } catch (e) { alert('실패: ' + (e.message || e)); return false; } finally { idle(); }
}
const insertAt = () => (S.psel.size ? Math.max(...S.psel) + 1 : S.pages.length);
async function openPages() { S.psel.clear(); $('pagesModal').hidden = false; await buildGrid(); }
let thumbObs = null;
async function buildGrid() {
  const g = $('pgrid'); g.textContent = '';
  if (thumbObs) thumbObs.disconnect();
  thumbObs = new IntersectionObserver((es) => es.forEach((en) => { if (en.isIntersecting) { thumbObs.unobserve(en.target); drawThumb(+en.target.dataset.i, en.target); } }), { root: g, rootMargin: '300px' });
  const n = S.pages.length;
  for (let i = 0; i < n; i++) {
    const card = document.createElement('div'); card.className = 'card' + (S.psel.has(i) ? ' sel' : '');
    const th = document.createElement('div'); th.className = 'th'; th.dataset.i = i;
    const ck = document.createElement('span'); ck.className = 'ck'; ck.textContent = '✓'; th.appendChild(ck);
    const no = document.createElement('div'); no.className = 'no'; no.textContent = `${i + 1} / ${n}`;
    const ca = document.createElement('div'); ca.className = 'ca';
    [['l', '⟲', '왼쪽으로 회전'], ['r', '⟳', '오른쪽으로 회전'], ['u', '◀', '앞으로'], ['d', '▶', '뒤로'], ['x', '🗑', '삭제']].forEach(([a, t, tt]) => {
      const b = document.createElement('button'); b.dataset.a = a; b.textContent = t; b.title = tt; ca.appendChild(b);
    });
    th.onclick = () => { S.psel.has(i) ? S.psel.delete(i) : S.psel.add(i); card.classList.toggle('sel', S.psel.has(i)); updSel(); };
    ca.onclick = (e) => { const b = e.target.closest('button'); if (b) cardAction(b.dataset.a, i); };
    card.append(th, no, ca); g.appendChild(card); thumbObs.observe(th);
  }
  updSel();
}
function updSel() {
  const k = S.psel.size;
  $('pmSelInfo').textContent = k ? `${k}개 선택됨 (${rangeText(S.psel)}) · 추가 위치: ${insertAt()}페이지 뒤` : '페이지를 눌러 선택 · 추가 시 맨 뒤에 붙습니다';
  $('pmSelAct').hidden = !k; $('pmAll').textContent = k === S.pages.length ? '선택 해제' : '전체 선택';
}
$('pmAll').onclick = () => {
  if (S.psel.size === S.pages.length) S.psel.clear(); else S.pages.forEach((_, i) => S.psel.add(i));
  document.querySelectorAll('#pgrid .card').forEach((c, i) => c.classList.toggle('sel', S.psel.has(i))); updSel();
};
async function drawThumb(i, host) {
  const P = S.pages[i]; if (!P) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2), s = Math.min(150 / P.w, 150 / P.h) * dpr;
  const vp = P.proxy.getViewport({ scale: s });
  const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  c.style.width = c.width / dpr + 'px'; c.style.height = c.height / dpr + 'px';
  try {
    await P.proxy.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp, annotationMode: annMode() }).promise;
    const ctx = c.getContext('2d'); (S.anns[i] || []).forEach((a) => drawAnn(ctx, a, s));
    host.appendChild(c);
  } catch (_) {}
}
function rotateIdx(d, idx, dir) { idx.forEach((i) => { const p = d.getPage(i); p.setRotation(degrees((((p.getRotation().angle + dir) % 360) + 360) % 360)); }); }
async function cardAction(a, i) {
  const n = S.pages.length;
  if (a === 'l' || a === 'r') return pageOp(async (d) => rotateIdx(d, [i], a === 'r' ? 90 : -90), '회전 중…');
  if (a === 'x') {
    if (n < 2) return toast('마지막 페이지는 삭제할 수 없습니다');
    if (!confirm(`${i + 1}페이지를 삭제할까요?`)) return;
    return pageOp(async (d) => d.removePage(i), '삭제 중…');
  }
  if (a === 'u' || a === 'd') {
    const j = a === 'u' ? i - 1 : i + 1; if (j < 0 || j >= n) return;
    if (await pageOp(async (d) => { const p = d.getPage(i); d.removePage(i); d.insertPage(j, p); }, '이동 중…')) { S.cur = j; }
  }
}
$('pmSelAct').onclick = async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const idx = [...S.psel].sort((x, y) => x - y), a = b.dataset.s;
  if (a === 'l' || a === 'r') return pageOp(async (d) => rotateIdx(d, idx, a === 'r' ? 90 : -90), '회전 중…');
  if (a === 'del') {
    if (idx.length >= S.pages.length) return toast('모든 페이지를 삭제할 수는 없습니다');
    if (!confirm(`${idx.length}개 페이지(${rangeText(idx)})를 삭제할까요?`)) return;
    return pageOp(async (d) => idx.slice().reverse().forEach((i) => d.removePage(i)), '삭제 중…');
  }
  if (a === 'dup') {
    return pageOp(async (d) => { const cp = await d.copyPages(d, idx); const at = idx[idx.length - 1] + 1; cp.forEach((p, k) => d.insertPage(at + k, p)); }, '복제 중…');
  }
  if (a === 'ext') { openSplit(rangeText(idx)); document.querySelector('input[name=sm][value=extract]').checked = true; updSplit(); return; }
  if (a === 'img') openImgExport(rangeText(idx));
};
$('pmBlank').onclick = () => {
  const at = insertAt(), ref = Math.max(0, at - 1);
  pageOp(async (d) => {
    const p = d.getPage(ref), sz = p.getSize(), r = p.getRotation().angle % 180 !== 0;
    d.insertPage(at, r ? [sz.height, sz.width] : [sz.width, sz.height]);   // 화면에 보이는 크기와 동일
  }, '추가 중…');
};
$('pmPdf').onclick = () => openList({
  title: 'PDF 삽입', hint: `선택한 PDF들이 ${insertAt()}페이지 뒤에 순서대로 들어갑니다.`, accept: 'application/pdf,.pdf', okLabel: '삽입',
  ok: async (files) => {
    const at = insertAt(); let cnt = 0;
    const srcs = []; for (const f of files) srcs.push(await loadPdfLib(await readFile(f), f.name));
    await pageOp(async (d) => { let pos = at; for (const s of srcs) { const ps = await d.copyPages(s, s.getPageIndices()); ps.forEach((p) => d.insertPage(pos++, p)); cnt += ps.length; } }, 'PDF 삽입 중…');
    if (cnt) toast(`${cnt}페이지를 삽입했습니다`);
  },
});
$('pmImg').onclick = () => openList({
  title: '이미지를 페이지로 삽입', hint: `${insertAt()}페이지 뒤에 이미지 한 장당 한 페이지로 들어갑니다.`, accept: 'image/*', imgOpts: true, okLabel: '삽입',
  ok: async (files, opts) => { const at = insertAt(); await pageOp(async (d) => { await addImagePages(d, files, opts, at); }, '이미지 삽입 중…'); },
});
$('pmSplit').onclick = () => openSplit(S.psel.size ? rangeText(S.psel) : '');
$('pmUndo').onclick = undo;
$('pmClose').onclick = () => { $('pagesModal').hidden = true; const P = S.pages[S.cur]; if (P) P.wrap.scrollIntoView({ block: 'start' }); };
$('btnPages').onclick = openPages;

/* ═════════ 공통 이벤트 ═════════ */
$('homeOpen').onclick = () => $('fileOpen').click();
$('btnOpen').onclick = () => { if (S.pages.length) $('newSheet').hidden = false; else $('fileOpen').click(); };
document.querySelectorAll('#newSheet [data-go]').forEach((b) => (b.onclick = () => { $('newSheet').hidden = true; $(b.dataset.go).click(); }));
$('fileOpen').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; openFile(f); };
$('btnUndo').onclick = undo;
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => { b.closest('.modal').hidden = true; if (b.closest('#listModal')) LM = null; }));
['dragenter', 'dragover'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.remove('dragover'); }));
window.addEventListener('drop', (e) => { const f = [...e.dataTransfer.files].find((x) => /pdf$/i.test(x.type) || /\.pdf$/i.test(x.name)); if (f) openFile(f); });
window.addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('keydown', (e) => {
  if (e.target.closest && e.target.closest('input,textarea,select')) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel) $('btnDel').click();
});

/* ═════════ 시작 ═════════ */
buildTools(); applyToolUI(); updateUI();
/* Android 뒤로가기: 열린 창부터 닫기 */
window.__nativeBack = () => {
  const open = [...document.querySelectorAll('.modal')].filter((m) => !m.hidden);
  if (open.length) { const m = open[open.length - 1]; if (m.id === 'listModal') LM = null; m.hidden = true; return true; }
  if (S.sel) { S.sel = null; redrawAll(); updateCtx(); return true; }
  if (S.tool !== 'hand') { setTool('hand'); return true; }
  if (S.dirty) { if (!confirm('저장하지 않은 변경 사항이 있습니다. 앱을 닫을까요?')) return true; }
  return false;
};
/* 다른 앱에서 "PDF 편집기로 열기" 한 파일 받기 */
window.__nativeOpen = async () => {
  if (!NATIVE) return;
  let info; try { info = JSON.parse(window.AndroidBridge.pending() || 'null'); } catch (_) { info = null; }
  if (!info) return;
  if (S.dirty && !confirm('저장하지 않은 변경 사항이 있습니다. 새 파일을 열까요?')) { window.AndroidBridge.pendingDone(); return; }
  busy('PDF 여는 중…');
  try {
    const out = new Uint8Array(info.size); let o = 0;
    for (let i = 0; i < info.chunks; i++) { const p = b64ToBytes(window.AndroidBridge.pendingChunk(i)); out.set(p, o); o += p.length; }
    window.AndroidBridge.pendingDone();
    await loadPdfLib(out, info.name);
    S.dirty = false; await openBytes(out, safeName(info.name, '.pdf'));
  } catch (e) { alert(e.message || e); } finally { idle(); updateUI(); }
};
pdfReady.then(() => {
  const v = NATIVE ? (() => { try { return JSON.parse(window.AndroidBridge.info()).version; } catch (_) { return '?'; } })() : '';
  $('secState').textContent = NATIVE ? `🔒 인터넷 권한 없는 앱 · v${v} · pdf.js ${pdfjsLib.version}`
    : SINGLE ? '🔒 네트워크 차단됨 · 이 파일 하나로 동작 · pdf.js ' + pdfjsLib.version : 'pdf.js ' + pdfjsLib.version + ' (개발 모드)';
  if (NATIVE) window.__nativeOpen();
}).catch((e) => { $('secState').textContent = '⚠️ PDF 엔진을 불러오지 못했습니다: ' + (e.message || e); });
if (location.hash === '#test') window.__S = S;   // 자동 테스트 전용
