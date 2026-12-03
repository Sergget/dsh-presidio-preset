// ISSUES#3 回归：通用部门词跳过必须可观测。
//
// 行为契约（默认行为不变，只增加可见性）：
//   1. ORG_GENERIC_NAMES 命中的机构名**不被替换**（设计取舍，既有 golden 依赖）
//   2. redact() 返回值带 skipped_generic（{词: 次数}），解释「为什么财务部脱了、
//      采购部没脱」
//   3. 非通用机构名照常替换，且不出现在 skipped 清单里
//
// 用法: node tests/node/generic-skip.mjs

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'index.mjs')).href);

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

const eng = new core.Engine({ dbPath: ':memory:' });
const sid = eng.registry.createSession();

// [1] 通用词不被替换，且出现在 skipped_generic
const r1 = eng.redact('采购部\n', sid, 'd1');
check('通用词采购部不被替换', r1.text.includes('采购部'), JSON.stringify(r1.text));
check('skipped_generic 记录采购部', r1.skipped_generic['采购部'] === 1,
  JSON.stringify(r1.skipped_generic));

// [2] 多个通用词累计计数
const r2 = eng.redact('采购部\n监察室\n', sid, 'd2');
check('多个通用词计数累加', (r2.skipped_generic['采购部'] || 0) >= 1 && (r2.skipped_generic['监察室'] || 0) >= 1,
  JSON.stringify(r2.skipped_generic));

// [3] 非通用机构名照常替换
const r3 = eng.redact('财务部\n', sid, 'd3');
check('非通用词财务部被替换', r3.text.includes('⟦PII:ORGANIZATION:'),
  JSON.stringify(r3.text));
check('财务部不在 skipped 清单', !r3.skipped_generic['财务部'],
  JSON.stringify(r3.skipped_generic));

// [4] 无跳过时 skipped_generic 为空对象（API 稳定，不 undefined）
const r4 = eng.redact('张三 13800138000\n', sid, 'd4');
check('无跳过时为空对象', r4.skipped_generic && Object.keys(r4.skipped_generic).length === 0,
  JSON.stringify(r4.skipped_generic));

// [5] skip 项不占用占位符序号
check('skip 不计入 n_replaced', r1.n_replaced === 0, 'n_replaced=' + r1.n_replaced);

console.log('\nGENERIC_SKIP ' + pass + ' passed, ' + failures.length + ' failed');
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_GENERIC_SKIP_PASS');
