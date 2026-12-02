// 정기 보안 점검: 런타임 라이브러리(pdfjs-dist, pdf-lib)의 새 버전·취약점 확인
// 출력(GITHUB_OUTPUT): update=true|false, summary=...
// 규칙
//  - npm audit 에 취약점이 있으면 즉시 수정 버전으로 올림
//  - 그 외에는 새 버전이 공개된 지 COOLDOWN_DAYS 일 지난 것만 채택 (악성 배포/즉시 회수 버전 회피)
const { execSync } = require('child_process');
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const COOLDOWN_DAYS = +(process.env.COOLDOWN_DAYS || 3);
const sh = (c) => execSync(c, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let audit = {};
try { audit = JSON.parse(sh('npm audit --omit=dev --omit=optional --json')); }
catch (e) { audit = JSON.parse(e.stdout || '{}'); }
const vulnerable = new Set(Object.keys(audit.vulnerabilities || {}));

const changes = [];
for (const [name, cur] of Object.entries(pkg.dependencies)) {
  const time = JSON.parse(sh(`npm view ${name} time --json`));
  const dist = JSON.parse(sh(`npm view ${name} dist-tags --json`));
  const latest = dist.latest;
  if (!latest || latest === cur) continue;
  const ageDays = (Date.now() - Date.parse(time[latest])) / 86400000;
  const urgent = vulnerable.has(name);
  if (urgent || ageDays >= COOLDOWN_DAYS) changes.push({ name, from: cur, to: latest, urgent, ageDays: ageDays.toFixed(1) });
  else console.log(`대기: ${name}@${latest} (공개 ${ageDays.toFixed(1)}일, 기준 ${COOLDOWN_DAYS}일)`);
}

const summary = changes.map((c) => `${c.name} ${c.from} → ${c.to}${c.urgent ? ' (취약점 수정)' : ''}`).join(', ');
console.log(changes.length ? '업데이트: ' + summary : '업데이트 없음');
console.log('취약 패키지:', vulnerable.size ? [...vulnerable].join(', ') : '없음');

if (process.argv.includes('--apply') && changes.length) {
  for (const c of changes) pkg.dependencies[c.name] = c.to;
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  sh('npm install --ignore-scripts --no-fund --no-audit');
  // 버전 올림 (패치)
  const v = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim().split('.').map(Number);
  v[2] += 1; fs.writeFileSync(path.join(root, 'VERSION'), v.join('.') + '\n');
  console.log('새 앱 버전:', v.join('.'));
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `update=${changes.length > 0}\nsummary=${summary || '없음'}\nvulnerable=${[...vulnerable].join(' ')}\n`);
}
