// 机构名首字残留回归。
//
// 现象（2026-12-03 发现）：没有地名前缀的机构名脱敏后**留下第一个字**：
//
//   上海某某科技有限公司  -> 上⟦PII:ORGANIZATION:0001⟧
//   太阳花科技有限公司    -> 太⟦PII:ORGANIZATION:0001⟧
//   某某科技有限公司      -> 某⟦PII:ORGANIZATION:0001⟧
//
// 根因两处：
//   1. FUNCTION_CHARS 把「上」「太」当虚词，「某」也在机构名首字排除需求里；
//      stripLeading 剥掉它们后，实体起点被前移一个字
//   2. trimOrgStart 的代词分支把「某某」的第一个「某」当成代词剥掉
//
// 为什么严重：脱敏后仍留一个字，是静默泄漏；「某某」在 HR 场景常是
// 用户刻意用来匿名的写法，留一半等于把匿名意图也暴露了。
//
// 用法: node tests/node/org-first-char.mjs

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
/** 脱敏后去掉占位符，剩下的就是泄漏的原文 */
function residue(text) {
  const sid = eng.registry.createSession();
  return eng.redact(text, sid, 'org').text.replace(/⟦PII:[A-Z_]+:\d+⟧/g, '');
}

// [1] 首字是「上」的机构名必须整段脱掉
for (const s of ['上海某某科技有限公司', '上海某某贸易有限公司', '上城区某某有限公司']) {
  check(`「${s}」无残留`, residue(s) === '', JSON.stringify(residue(s)));
}

// [2] 首字是「太」
for (const s of ['太阳花科技有限公司', '太阳花贸易有限公司']) {
  check(`「${s}」无残留`, residue(s) === '', JSON.stringify(residue(s)));
}

// [3] 「某某」开头的匿名写法（HR 场景高频）
for (const s of ['某某科技有限公司', '某某贸易有限公司']) {
  check(`「${s}」无残留`, residue(s) === '', JSON.stringify(residue(s)));
}

// [4] 「某某」出现在中间时同样要整段脱掉
check('「广州某某贸易有限公司」无残留', residue('广州某某贸易有限公司') === '');

// [5] 回归护栏：代词+后缀这类**本来就该保留**的短语不能被误脱
//     （F-06 的原意就是"他是公司"里的"他"不是机构主体的一部分）
for (const s of ['他是公司', '我公司', '该公司', '贵公司']) {
  check(`「${s}」保持原样（不该脱）`, residue(s) === s, JSON.stringify(residue(s)));
}

// [6] 带地名的机构名（原本就正常）不能回退
for (const s of ['广州太阳花科技有限公司', '北京某某科技有限公司']) {
  check(`「${s}」仍正常脱敏`, residue(s) === '', JSON.stringify(residue(s)));
}

// [7] 普通机构名不受影响
check('「市民政局」仍被识别', residue('市民政局') === '');
check('「宣城市人民检察院」仍被识别', residue('宣城市人民检察院') === '');

console.log(`\nORG_FIRST_CHAR ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_ORG_FIRST_CHAR_PASS');
