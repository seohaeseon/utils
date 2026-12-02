// 배포 파일(dist/pdf-editor.html)을 오프라인 file:// 로 열어 핵심 기능·보안을 검증한다.
// 사용: npm run build && npm test     (CI 에서 매 빌드·정기 보안 점검 때 실행)
const { chromium } = require('playwright');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs'), path = require('path'), os = require('os');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const O = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfe2e-'));
const APP = 'file://' + path.join(ROOT, 'dist/pdf-editor.html') + '#test';
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

/* ── 작은 바이너리 파서들 (외부 도구 없이 검증) ── */
function unzip(buf) {   // 무압축 ZIP 만 (앱이 만드는 형식)
  const out = {}; let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const crc = buf.readUInt32LE(p + 14), sz = buf.readUInt32LE(p + 18), nl = buf.readUInt16LE(p + 26), xl = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + nl).toString('utf8'), data = buf.subarray(p + 30 + nl + xl, p + 30 + nl + xl + sz);
    out[name] = { data, crcOk: crc32(data) === crc }; p += 30 + nl + xl + sz;
  }
  return out;
}
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = ~0 >>> 0; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return ~c >>> 0; }
function pngInfo(b) {
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20); let p = 8, dpi = null;
  while (p < b.length) { const len = b.readUInt32BE(p), t = b.toString('latin1', p + 4, p + 8); if (t === 'pHYs' && b[p + 16] === 1) dpi = b.readUInt32BE(p + 8) * 0.0254; if (t === 'IDAT') break; p += 12 + len; }
  return { w, h, dpi };
}
function jpgInfo(b) {
  let p = 2, dpi = null, w, h;
  while (p < b.length && b[p] === 0xff) {
    const m = b[p + 1], len = b.readUInt16BE(p + 2);
    if (m === 0xe0 && b.toString('latin1', p + 4, p + 9) === 'JFIF\0' && b[p + 11] === 1) dpi = b.readUInt16BE(p + 12);
    if (m >= 0xc0 && m <= 0xc3) { h = b.readUInt16BE(p + 5); w = b.readUInt16BE(p + 7); break; }
    p += 2 + len;
  }
  return { w, h, dpi };
}
const mkPdf = async (n, label, w = 400, h = 560) => {
  const d = await PDFDocument.create(), f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < n; i++) d.addPage([w, h]).drawText(`${label} ${i + 1}`, { x: 40, y: h - 60, size: 32, font: f });
  return d.save();
};

(async () => {
  fs.writeFileSync(path.join(O, 'A.pdf'), await mkPdf(3, 'A'));
  fs.writeFileSync(path.join(O, 'B.pdf'), await mkPdf(2, 'B', 600, 400));
  // JPEG2000 이미지만 있는 PDF
  {
    const d = await PDFDocument.create(), pg = d.addPage([200, 100]);
    const ref = d.context.register(d.context.stream(fs.readFileSync(path.join(FIX, 't.jp2')), { Type: 'XObject', Subtype: 'Image', Width: 200, Height: 100, Filter: 'JPXDecode' }));
    pg.node.setXObject(require('pdf-lib').PDFName.of('Im0'), ref);
    const L = require('pdf-lib');
    pg.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(200, 0, 0, 100, 0, 0), L.drawObject('Im0'), L.popGraphicsState());
    fs.writeFileSync(path.join(O, 'jpx.pdf'), await d.save());
  }

  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, acceptDownloads: true, offline: true });
  const p = await ctx.newPage();
  const errs = [], ext = [], dialogs = [];
  p.on('pageerror', (e) => errs.push('pageerror ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errs.push(m.type() + ' ' + m.text().slice(0, 200)); });
  p.on('response', (r) => { if (!/^(file|blob|data):/.test(r.url())) ext.push(r.url()); });
  p.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  const dl = async (fn) => { const [d] = await Promise.all([p.waitForEvent('download', { timeout: 120000 }), fn()]); const f = path.join(O, 'dl_' + Date.now() + '_' + d.suggestedFilename()); await d.saveAs(f); return { buf: fs.readFileSync(f), name: d.suggestedFilename() }; };
  const choose = async (fn, files) => { const [fc] = await Promise.all([p.waitForEvent('filechooser'), fn()]); await fc.setFiles(files); };
  const saveCopy = () => dl(async () => { await p.click('#btnSave'); await p.click('#saveCopy'); });
  const pixels = (buf, pts) => p.evaluate(async ([b64, pts]) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; const x = c.getContext('2d'); x.drawImage(bmp, 0, 0);
    return { w: c.width, h: c.height, px: pts.map(([fx, fy]) => [...x.getImageData(Math.floor(fx * c.width), Math.floor(fy * c.height), 1, 1).data].slice(0, 3)) };
  }, [buf.toString('base64'), pts]);
  const redCount = (buf) => p.evaluate(async (b64) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; const x = c.getContext('2d'); x.drawImage(bmp, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 80 && d[i + 2] < 80) n++; return n;
  }, buf.toString('base64'));

  await p.goto(APP);
  await p.waitForFunction(() => /네트워크 차단/.test(document.getElementById('secState').textContent), null, { timeout: 20000 });
  ok(true, 'app loads offline: ' + (await p.textContent('#secState')));

  // 1. 병합
  await choose(() => p.click('#homeMerge'), [path.join(O, 'B.pdf'), path.join(O, 'A.pdf')]);
  await p.click('#lmOk'); await p.waitForFunction(() => window.__S && __S.pages.length === 5);
  let r = await saveCopy(), d = await PDFDocument.load(r.buf);
  ok(d.getPages().map((x) => x.getSize().width).join() === '400,400,400,600,600', 'merge A(3)+B(2) keeps order and page sizes');

  // 2. 바이트 동일 사본
  await p.setInputFiles('#fileOpen', path.join(O, 'A.pdf')); await p.waitForFunction(() => __S.pages.length === 3 && __S.name === 'A.pdf');
  r = await saveCopy(); ok(Buffer.compare(r.buf, fs.readFileSync(path.join(O, 'A.pdf'))) === 0, 'unchanged copy is byte-identical');

  // 3. 분할
  await p.click('#btnSave'); await p.click('#saveSplit'); await p.check('input[name=sm][value=groups]'); await p.fill('#spRange', '1-2; 3');
  r = await dl(() => p.click('#spGo'));
  const z = unzip(r.buf), names = Object.keys(z).sort(), counts = [];
  for (const n of names) counts.push((await PDFDocument.load(z[n].data)).getPageCount());
  ok(names.length === 2 && counts.join() === '2,1' && names.every((n) => z[n].crcOk), `split "1-2; 3" → ${names.join(', ')} (${counts}) zip crc ok`);
  await p.click('#btnSave'); await p.click('#saveSplit'); await p.check('input[name=sm][value=extract]'); await p.fill('#spRange', '3,1');
  r = await dl(() => p.click('#spGo')); d = await PDFDocument.load(r.buf);
  ok(d.getPageCount() === 2 && /p3_1/.test(r.name), 'extract "3,1" keeps typed order: ' + r.name);
  await p.click('#btnSave'); await p.click('#saveSplit'); await p.check('input[name=sm][value=single]');
  r = await dl(() => p.click('#spGo')); ok(Object.keys(unzip(r.buf)).length === 3, 'split into single pages (3 files)');

  // 4. PDF → PNG / JPG
  await p.click('#btnSave'); await p.click('#saveImg'); await p.selectOption('#imgDpi', '150'); await p.fill('#imgRange', '1');
  r = await dl(() => p.click('#imgGo')); let im = pngInfo(r.buf);
  ok(im.w === 833 && im.h === 1167 && Math.round(im.dpi) === 150, `PNG 150dpi exact size ${im.w}x${im.h} dpi=${im.dpi && im.dpi.toFixed(2)}`);
  await p.click('#btnSave'); await p.click('#saveImg'); await p.click('#imgFmt button[data-v=jpeg]'); await p.selectOption('#imgDpi', '300'); await p.fill('#imgRange', '');
  r = await dl(() => p.click('#imgGo'));
  const jz = unzip(r.buf), ji = Object.values(jz).map((x) => jpgInfo(x.data));
  ok(ji.length === 3 && ji.every((x) => x.w === 1667 && x.h === 2333 && x.dpi === 300), 'JPG 300dpi all pages exact size + DPI metadata');

  // 5. 페이지 관리
  await p.click('#btnPages'); await p.waitForTimeout(300);
  await p.locator('#pgrid .th').nth(1).click(); await p.click('#pmSelAct [data-s=dup]'); await p.waitForFunction(() => __S.pages.length === 4);
  await p.locator('#pgrid .th').nth(0).click(); await p.click('#pmSelAct [data-s=del]'); await p.waitForFunction(() => __S.pages.length === 3);
  await p.locator('#pgrid .card').nth(0).locator('[data-a=r]').click(); await p.waitForTimeout(500);
  await p.click('#pmBlank'); await p.waitForFunction(() => __S.pages.length === 4);
  await p.click('#pmClose');
  r = await saveCopy(); d = await PDFDocument.load(r.buf);
  ok(d.getPageCount() === 4 && d.getPage(0).getRotation().angle === 90, 'duplicate / delete / rotate / blank page');
  await p.click('#btnUndo'); await p.waitForFunction(() => __S.pages.length === 3); ok(true, 'undo page operation');

  // 6. 이미지 → PDF (무손실 + EXIF 회전)
  await p.click('#btnOpen'); await choose(() => p.click('#newSheet [data-go=homeImg]'), [path.join(FIX, 'rot6.jpg'), path.join(FIX, 'plain.png'), path.join(FIX, 'green.webp')]);
  await p.selectOption('#ipMargin', '0'); await p.click('#lmOk'); await p.waitForFunction(() => __S.pages.length === 3 && /^green/.test(__S.name));
  r = await saveCopy();
  const jpg = fs.readFileSync(path.join(FIX, 'rot6.jpg')), sos = jpg.indexOf(Buffer.from([0xff, 0xda]));
  ok(r.buf.includes(jpg.subarray(sos, jpg.length - 2)), 'JPEG embedded byte-for-byte (no recompression)');
  await p.click('#btnSave'); await p.click('#saveImg'); await p.click('#imgFmt button[data-v=png]'); await p.selectOption('#imgDpi', '72'); await p.fill('#imgRange', '3');
  r = await dl(() => p.click('#imgGo'));
  const px = await pixels(r.buf, [[0.3, 0.5], [0.7, 0.5]]);
  ok(px.h > px.w && px.px[0][2] > 200 && px.px[1][0] > 200, `EXIF orientation 6 upright (portrait, left=blue right=red) ${JSON.stringify(px)}`);

  // 7. JPEG2000 (wasm 디코더)
  await p.setInputFiles('#fileOpen', path.join(O, 'jpx.pdf')); await p.waitForFunction(() => __S.name === 'jpx.pdf');
  await p.click('#btnSave'); await p.click('#saveImg'); await p.selectOption('#imgDpi', '72'); await p.fill('#imgRange', '');
  r = await dl(() => p.click('#imgGo'));
  const jx = await pixels(r.buf, [[0.25, 0.5], [0.75, 0.5]]);
  ok(jx.px[0][0] > 200 && jx.px[0][2] < 60 && jx.px[1][2] > 200 && jx.px[1][0] < 60, 'JPEG2000 image decoded ' + JSON.stringify(jx.px));

  // 8. 암호화 PDF 거부
  dialogs.length = 0;
  await p.setInputFiles('#fileOpen', path.join(FIX, 'enc.pdf')); await p.waitForTimeout(1500);
  ok(dialogs.some((x) => /암호/.test(x)), 'encrypted PDF rejected with clear message');

  // 9. 주석(펜·한글 텍스트) 합성 저장
  await p.setInputFiles('#fileOpen', path.join(O, 'A.pdf')); await p.waitForFunction(() => __S.name === 'A.pdf');
  await p.click('[data-tool=pen]'); const bx = await p.locator('.page').first().boundingBox();
  await p.mouse.move(bx.x + 40, bx.y + 300); await p.mouse.down(); for (let k = 1; k < 15; k++) await p.mouse.move(bx.x + 40 + k * 15, bx.y + 300); await p.mouse.up();
  await p.click('[data-tool=text]'); await p.mouse.click(bx.x + 40, bx.y + 150); await p.fill('#textInput', '한글 주석'); await p.click('#textOk');
  r = await saveCopy(); fs.writeFileSync(path.join(O, 'annot.pdf'), r.buf);
  await p.setInputFiles('#fileOpen', path.join(O, 'annot.pdf')); await p.waitForFunction(() => __S.name === 'annot.pdf');
  await p.click('#btnSave'); await p.click('#saveImg'); await p.fill('#imgRange', '1'); await p.selectOption('#imgDpi', '72');
  r = await dl(() => p.click('#imgGo'));
  ok((await redCount(r.buf)) > 100, 'pen annotation baked into saved PDF');

  // 10. 인쇄 준비
  await p.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed = document.querySelectorAll('#printArea img').length; }; });
  await p.click('#btnSave'); await p.click('#savePrint'); await p.click('#prGo');
  await p.waitForFunction(() => window.__printed > 0, null, { timeout: 60000 });
  ok((await p.evaluate(() => window.__printed)) === 3, 'print prepares all pages');

  // 11. 보안
  const sec = await p.evaluate(async () => {
    const r = {};
    r.fetch = await fetch('https://example.com').then(() => false, () => true);
    r.xhr = (() => { try { const x = new XMLHttpRequest(); x.open('GET', 'https://example.com', false); x.send(); return false; } catch (e) { return true; } })();
    r.img = await new Promise((res) => { const i = new Image(); i.onload = () => res(false); i.onerror = () => res(true); i.src = 'https://example.com/a.png'; });
    r.ws = await new Promise((res) => { try { const w = new WebSocket('wss://example.com'); w.onopen = () => res(false); w.onerror = () => res(true); setTimeout(() => res(true), 3000); } catch (e) { res(true); } });
    r.eval = await new Promise((res) => { window.__ev = 'none'; const s = document.createElement('script'); s.src = URL.createObjectURL(new Blob(["try{eval('1');window.__ev='allowed'}catch(e){window.__ev='blocked'}"], { type: 'text/javascript' })); s.onload = () => res(window.__ev === 'blocked'); document.body.appendChild(s); });
    r.inline = await new Promise((res) => { window.__x = 0; const s = document.createElement('script'); s.textContent = 'window.__x=1'; document.body.appendChild(s); setTimeout(() => res(window.__x === 0), 200); });
    r.storage = (() => { try { return localStorage.length === 0; } catch (e) { return true; } })();
    return r;
  });
  ok(Object.values(sec).every(Boolean), 'CSP blocks network/eval/injected script: ' + JSON.stringify(sec));
  ok(ext.length === 0, 'zero external network responses ' + JSON.stringify(ext));
  const real = errs.filter((e) => !/example\.com|net::|font-src data:|Executing inline script violates|Refused to connect|Connecting to|willReadFrequently/.test(e));
  ok(real.length === 0, 'no unexpected console errors ' + JSON.stringify(real.slice(0, 5)));

  // 12. 배포 파일 정적 검사
  const html = fs.readFileSync(path.join(ROOT, 'dist/pdf-editor.html'), 'utf8');
  ok(!/quickjs/i.test(html), 'PDF JavaScript engine (quickjs) not bundled');
  ok(/script-src 'sha256-[A-Za-z0-9+/=]+' blob: 'wasm-unsafe-eval'/.test(html) && !/'unsafe-eval'|script-src[^;]*'unsafe-inline'/.test(html), 'strict CSP present');

  await b.close();
  fs.rmSync(O, { recursive: true, force: true });
  console.log(failed ? `\n${failed} test(s) FAILED` : '\nALL TESTS PASSED');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
