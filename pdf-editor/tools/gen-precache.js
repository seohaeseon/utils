// 사용법: node tools/gen-precache.js  → precache.json 생성(서비스워커가 오프라인용으로 미리 저장할 파일 목록)
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const out = [];
(function walk(d) {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name), rel = path.relative(root, p).split(path.sep).join('/');
    if (f.isDirectory()) { if (!['tools', 'node_modules', 'test'].includes(f.name)) walk(p); }
    else if (!['precache.json', 'sw.js', 'README.md'].includes(rel) && !rel.startsWith('LICENSE')) out.push(rel);
  }
})(root);
const ver = require('crypto').createHash('sha1').update(out.map((f) => f + fs.statSync(path.join(root, f)).size + fs.statSync(path.join(root, f)).mtimeMs).join()).digest('hex').slice(0, 10);
fs.writeFileSync(path.join(root, 'precache.json'), JSON.stringify({ version: ver, files: ['./'].concat(out) }));
console.log(out.length + ' files, version ' + ver);
