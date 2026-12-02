// node_modules(package-lock.json의 무결성 해시로 검증된 패키지) → lib/ 로 배포에 필요한 파일만 복사
// 사용: npm ci && npm run vendor   (CI는 실행 후 git diff 로 lib/가 lockfile과 일치하는지 확인)
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), nm = path.join(root, 'node_modules'), lib = path.join(root, 'lib');
const pkgVer = (p) => JSON.parse(fs.readFileSync(path.join(nm, p, 'package.json'), 'utf8')).version;
const want = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies;
for (const [p, v] of Object.entries(want)) if (pkgVer(p) !== v) throw new Error(`${p} ${pkgVer(p)} != ${v} (npm ci 필요)`);
fs.rmSync(lib, { recursive: true, force: true });
const cp = (from, to) => { fs.mkdirSync(path.dirname(path.join(lib, to)), { recursive: true }); fs.copyFileSync(path.join(nm, from), path.join(lib, to)); };
const cpDir = (from, to, filter = () => true) => {
  for (const f of fs.readdirSync(path.join(nm, from))) if (filter(f)) cp(`${from}/${f}`, `${to}/${f}`);
};
cp('pdfjs-dist/legacy/build/pdf.min.mjs', 'pdf.min.mjs');
cp('pdfjs-dist/legacy/build/pdf.worker.min.mjs', 'pdf.worker.min.mjs');
cp('pdf-lib/dist/pdf-lib.min.js', 'pdf-lib.min.js');
cpDir('pdfjs-dist/cmaps', 'cmaps', (f) => f.endsWith('.bcmap'));
cpDir('pdfjs-dist/standard_fonts', 'standard_fonts', (f) => !/LICENSE/i.test(f));
cp('pdfjs-dist/wasm/openjpeg.wasm', 'wasm/openjpeg.wasm');   // JPEG2000
cp('pdfjs-dist/wasm/jbig2.wasm', 'wasm/jbig2.wasm');         // JBIG2 (스캔 문서)
// 라이선스 고지
cp('pdfjs-dist/LICENSE', 'licenses/pdfjs-LICENSE');
cp('pdf-lib/LICENSE.md', 'licenses/pdf-lib-LICENSE.md');
cp('pdfjs-dist/cmaps/LICENSE', 'licenses/cmaps-LICENSE');
cpDir('pdfjs-dist/wasm', 'licenses', (f) => f.startsWith('LICENSE_'));
for (const f of fs.readdirSync(path.join(nm, 'pdfjs-dist/standard_fonts'))) if (/LICENSE/i.test(f)) cp(`pdfjs-dist/standard_fonts/${f}`, `licenses/standard_fonts-${f}`);
fs.writeFileSync(path.join(lib, 'VERSIONS.txt'), Object.entries(want).map(([p, v]) => `${p}@${v}`).join('\n') + '\n');
console.log('vendored:', Object.entries(want).map(([p, v]) => `${p}@${v}`).join(', '));
