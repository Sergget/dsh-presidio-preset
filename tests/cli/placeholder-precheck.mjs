// B2 写侧占位符预检回归（PLAN-productization §7.1-B2）。
//
// 行为契约：
//   1. 被大模型改坏的占位符（全角冒号 / 多余空格 / 方括号 / 小写类型）要能被发现
//   2. 给出规范形态建议，并标明该建议在给定映射里能否还原
//   3. **合规占位符绝不能进候选**——误报会让用户改坏本来正确的文件
//   4. 纯函数、无隐式状态（同一输入连续调用结果一致）
//   5. 工具只报告不替换：函数签名里没有"改写文本"的能力，也不返回替换后的文本
//
// 用法: node tests/cli/placeholder-precheck.mjs

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const M = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'mapping.mjs')).href);

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

const map = new Map([
  ['⟦PII:PERSON:0001⟧', '钟丽娜'],
  ['⟦PII:PHONE_NUMBER:0001⟧', '13800138000'],
]);

// [1] 全角冒号
const fullWidth = M.findNearPlaceholders('联系 ⟦PII：PERSON:0001⟧ 先生', map);
check('全角冒号被识别', fullWidth.length === 1, JSON.stringify(fullWidth));
check('全角冒号给出规范建议', fullWidth[0]?.suggestion === '⟦PII:PERSON:0001⟧', JSON.stringify(fullWidth[0]));
check('全角冒号标记为可还原', fullWidth[0]?.resolvable === true);

// [2] 冒号后多余空格
const spaced = M.findNearPlaceholders('⟦PII: PERSON:0001⟧', map);
check('多余空格被识别', spaced.length === 1, JSON.stringify(spaced));
check('多余空格建议正确', spaced[0]?.suggestion === '⟦PII:PERSON:0001⟧');

// [3] 方括号替代书名号
const bracket = M.findNearPlaceholders('[[PII:PHONE_NUMBER:0001]]', map);
check('方括号被识别', bracket.length === 1, JSON.stringify(bracket));
check('方括号建议正确', bracket[0]?.suggestion === '⟦PII:PHONE_NUMBER:0001⟧');

// [4] 类型小写 + 编号未补零
const messy = M.findNearPlaceholders('⟦PII：person:1⟧', map);
check('小写类型被识别', messy.length === 1, JSON.stringify(messy));
check('类型转大写且编号补零', messy[0]?.suggestion === '⟦PII:PERSON:0001⟧', JSON.stringify(messy[0]));
check('映射中存在则标记可还原', messy[0]?.resolvable === true);

// [5] 合规占位符不得误报（这条最关键）
const clean = M.findNearPlaceholders('⟦PII:PERSON:0001⟧ 与 ⟦PII:PHONE_NUMBER:0001⟧', map);
check('合规占位符零误报', clean.length === 0, JSON.stringify(clean));

// [6] 纯文本里没有占位符时返回空
check('无占位符返回空数组', M.findNearPlaceholders('普通文本，没有占位符', map).length === 0);

// [7] 无隐式状态：连续调用结果一致（PH_RE 有 g 标志，早期写法会漂移）
const r1 = M.findNearPlaceholders('⟦PII：PERSON:0001⟧', map);
const r2 = M.findNearPlaceholders('⟦PII：PERSON:0001⟧', map);
check('连续调用结果一致', r1.length === r2.length && r1.length === 1, `${r1.length}/${r2.length}`);

// [8] 同一写法重复出现只报一次（避免刷屏）
const dup = M.findNearPlaceholders('⟦PII：PERSON:0001⟧ 和 ⟦PII：PERSON:0001⟧', map);
check('重复写法去重', dup.length === 1, JSON.stringify(dup));

// [9] 映射里没有对应项时 resolvable=false——不能谎称能还原
const unknown = M.findNearPlaceholders('⟦PII：UNKNOWN_TYPE:9999⟧', map);
check('映射无对应项标记不可还原', unknown[0]?.resolvable === false, JSON.stringify(unknown[0]));

// [10] 只报告不替换：函数不改变输入文本，也不返回替换结果
const src = '联系 ⟦PII：PERSON:0001⟧ 先生';
const before = src;
M.findNearPlaceholders(src, map);
check('不修改输入文本', src === before);
check('只返回候选不返回改写文本',
  !('text' in (M.findNearPlaceholders(src, map)[0] || {})),
  JSON.stringify(M.findNearPlaceholders(src, map)[0]));

console.log(`\nPLACEHOLDER_PRECHECK ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_PLACEHOLDER_PRECHECK_PASS');
