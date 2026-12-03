// 人名末字残留回归（ISSUES#10）。
//
// 现象：3 字人名的末字若落在 NON_NAME_CHARS 里（该集合混有大量真实人名字），
// 3 字候选被拒，退化成 2 字候选，末字留在文件里：
//   欧阳修 → ⟦PII:PERSON:0001⟧修
//   王羲之 → ⟦PII:PERSON:0001⟧之
//
// 修法：3 字人名只看第二字，末字不参与该闸；2 字名判定不变。
//
// 另附已知限制（复姓/生僻第二字/四字名）的**当前行为快照**：
// 这些还没修，测试把它们固定下来，将来修好会在这里看到变化，
// 而不是靠人记得「以前漏过谁」。
//
// 用法: node tests/node/person-last-char.mjs

import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'index.mjs')).href);

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

const eng = new core.Engine({ dbPath: ':memory:' });
function redact(text) {
  return eng.redact(text, eng.registry.createSession(), 'p').text;
}
/** 去掉占位符后剩下的就是泄漏内容 */
function residue(text) {
  return redact(text).replace(/⟦PII:[A-Z_]+:\d+⟧/g, '');
}

// [1] 末字在 NON_NAME_CHARS 里的 3 字名，必须整段脱掉
const fixed = ['欧阳修', '王羲之', '司马懿', '曹孟德'];
for (const n of fixed) {
  check(`「${n}」无残留`, residue(n) === '', JSON.stringify(residue(n)));
}

// [2] 常规 3 字名不回退
for (const n of ['王晓明', '李建国', '张志强', '刘德华', '苏东坡', '白居易', '李清照']) {
  check(`「${n}」仍整段脱敏`, residue(n) === '', JSON.stringify(residue(n)));
}

// [3] 2 字名判定不变（golden 行为）
for (const n of ['杜甫', '周涛', '钟丽娜']) {
  check(`「${n}」仍整段脱敏`, residue(n) === '', JSON.stringify(residue(n)));
}

// [4] 不得因为放宽末字就把常见短语误判成 3 字人名。
//     这些都是公文里的高频非人名短语，若被当人名脱掉是严重误报。
const phrases = ['习近平新时代', '信息化建设', '标准化管理', '数据资源科', '政务服务科'];
for (const p of phrases) {
  const out = redact(p);
  check(`「${p}」不被当人名整段脱掉`, out !== '⟦PII:PERSON:0001⟧', `got=${JSON.stringify(out)}`);
}

// [5] 已知限制快照：这些还没修，固定当前行为防止悄悄变化
//     修好之后这里会变成 "已修复"，届时改断言即可（见 ISSUES#10）
const knownGaps = [
  { name: '诸葛亮', why: '复姓「诸葛」不在单字姓氏表' },
  { name: '上官婉儿', why: '复姓「上官」不在单字姓氏表' },
  { name: '林徽因', why: '第二字「徽」在 NON_NAME_CHARS 里' },
];
for (const g of knownGaps) {
  const out = redact(g.name);
  const stillLeaks = out.includes(g.name) || out.replace(/⟦PII:[A-Z_]+:\d+⟧/g, '') !== '';
  console.log(`  note 「${g.name}」${stillLeaks ? '仍漏检/残留' : '已整段脱敏'}（${g.why}）`);
  check(`已知限制「${g.name}」当前仍是漏检（修复后请更新此断言）`, stillLeaks, `got=${JSON.stringify(out)}`);
}

console.log(`\nPERSON_LAST_CHAR ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_PERSON_LAST_CHAR_PASS');
