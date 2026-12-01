// node tools/build-single.js → dist/pdf-editor.html (모든 코드 포함, 네트워크 차단 CSP)
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), rd = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const esc = (t) => t.replace(/<\/script/gi, '<\\/script');
let html = rd('index.html');
const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; worker-src blob:; connect-src blob: data:; font-src 'none'; form-action 'none'">`;
html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n' + csp)
  .replace(/<link rel="(manifest|icon|apple-touch-icon)"[^>]*>\n?/g, '')
  .replace('<link rel="stylesheet" href="style.css">', () => `<style>${rd('style.css')}</style>`)
  .replace(/<script src="lib\/pdf\.min\.js"><\/script>/, () => `<script>window.SINGLE=true;</script>\n<script type="text/plain" id="pdfWorker">${esc(rd('lib/pdf.worker.min.js'))}</script>\n<script>${esc(rd('lib/pdf.min.js'))}</script>`)
  .replace(/<script src="lib\/pdf-lib\.min\.js"><\/script>/, () => `<script>${esc(rd('lib/pdf-lib.min.js'))}</script>`)
  .replace(/<script src="app\.js"><\/script>/, () => `<script>${esc(rd('app.js'))}</script>`);
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist/pdf-editor.html'), html);
console.log('dist/pdf-editor.html', (html.length / 1048576).toFixed(2) + ' MB');
