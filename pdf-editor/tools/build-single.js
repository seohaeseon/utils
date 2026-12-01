// 사용법: node tools/build-single.js  →  dist/pdf-editor.html (+ .sha256)
// 모든 코드·글꼴·디코더를 한 파일에 담고, CSP로 네트워크 접속을 원천 차단한다.
// - 실행 가능한 인라인 스크립트는 부트스트랩 1개뿐이며 SHA-256 해시로만 허용 ('unsafe-inline' 없음)
// - 라이브러리 코드는 실행되지 않는 데이터 블록(text/plain)에 담고 부트스트랩이 blob URL로 로드
// - 'unsafe-eval' 없음 (CVE-2024-4367 계열 폰트 eval 공격 차단), WebAssembly만 'wasm-unsafe-eval'로 허용
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = path.join(__dirname, '..');
const rd = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const rb = (f) => fs.readFileSync(path.join(root, f));

// 워커: file:// (출처 null)에서는 모듈 워커가 막히므로 classic 워커 스크립트로 변환
function toClassicWorker(src) {
  const exp = 'export{WorkerMessageHandler};';
  if (!src.trimEnd().endsWith(exp)) throw new Error('워커 export 형식이 예상과 다름');
  src = src.trimEnd().slice(0, -exp.length);
  src = src.split('import.meta.url').join('self.location.href');
  if (/\bimport\.meta\b|^\s*(import|export)\s[\w{*]/m.test(src)) throw new Error('워커에 모듈 전용 구문이 남아 있음');
  return src;
}
const code = { pdfjs: rd('lib/pdf.min.mjs'), worker: toClassicWorker(rd('lib/pdf.worker.min.mjs')), pdflib: rd('lib/pdf-lib.min.js'), app: rd('app.js') };

// 데이터 블록 안에서 HTML 파서가 블록을 조기 종료하지 않도록 '<' 뒤에 표식 문자를 넣는다(실행 시 제거).
const all = Object.values(code).join('');
const MARK = ['⁣', '⁤', '⁡', '⁢', '⁠'].find((c) => !all.includes(c));
if (!MARK) throw new Error('사용 가능한 표식 문자가 없습니다');
const esc = (t) => t.replace(/</g, '<' + MARK);

// 자산: cmaps 전체, 표준 글꼴, JPEG2000/JBIG2 디코더(wasm)
const assets = {};
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  for (const f of fs.readdirSync(path.join(root, 'lib', dir))) {
    if (/LICENSE/i.test(f) || f.endsWith('.js')) continue;
    assets[`${dir}/${f}`] = rb(`lib/${dir}/${f}`).toString('base64');
  }
}

const boot = `(function(){"use strict";
var M=${JSON.stringify(MARK)};
function t(id){var e=document.getElementById(id);var s=e.textContent.split("<"+M).join("<");e.textContent="";return s;}
function u(id){return URL.createObjectURL(new Blob([t(id)],{type:"text/javascript"}));}
window.__SRC={pdfjs:u("src-pdfjs"),worker:u("src-worker")};
function load(src){return new Promise(function(ok,no){var s=document.createElement("script");s.src=src;s.onload=ok;s.onerror=no;document.body.appendChild(s);});}
load(u("src-pdflib")).then(function(){return load(u("src-app"));}).catch(function(e){alert("앱을 불러오지 못했습니다: "+e);});
})();`;
const bootHash = crypto.createHash('sha256').update(boot, 'utf8').digest('base64');

const csp = [
  "default-src 'none'",
  `script-src 'sha256-${bootHash}' blob: 'wasm-unsafe-eval'`,
  'worker-src blob:',
  "style-src 'unsafe-inline'",
  'img-src blob: data:',
  'font-src data:',
  'connect-src blob: data:',
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "manifest-src 'none'",
  "media-src 'none'",
].join('; ');

let html = rd('index.html')
  .replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${csp}">`)
  .replace('<link rel="stylesheet" href="style.css">', () => `<style>${rd('style.css')}</style>`);
const blocks = Object.entries(code).map(([k, v]) => `<script type="text/plain" id="src-${k}">${esc(v)}</script>`).join('\n') +
  `\n<script type="application/json" id="src-assets">${JSON.stringify(assets)}</script>\n<script>${boot}</script>`;
html = html.replace(/<!--SCRIPTS-->[\s\S]*<!--\/SCRIPTS-->/, () => blocks);

// 검증: 외부 URL 로드/실행 경로가 없는지
if (/<(script|link|img|iframe)[^>]+(src|href)=["']?(https?:|\/\/)/i.test(html)) throw new Error('외부 리소스 참조 발견');
if (html.includes("'unsafe-eval'") || /script-src[^;]*'unsafe-inline'/.test(html)) throw new Error('CSP 약화 발견');

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist/pdf-editor.html');
fs.writeFileSync(out, html);
const sha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
fs.writeFileSync(out + '.sha256', `${sha}  pdf-editor.html\n`);
console.log(`dist/pdf-editor.html  ${(html.length / 1048576).toFixed(2)} MB  sha256=${sha}`);
