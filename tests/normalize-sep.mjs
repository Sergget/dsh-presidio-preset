// 归一化边界测试：数字间分隔符的吞噬语义。
//
// 背景（2026-11-28 修复）：原文「证件号␣手机号」时，旧逻辑只防了「左侧已是完整
// 手机号」，反向没防，两个实体被吞成一个 29 位串，双双漏检。
// 本测试锁住两侧行为：
//   1. 同一实体内部的分隔符必须吞（否则插值写法识别不出来）
//   2. 两个各自完整的实体之间的分隔符必须保留（否则粘成一串全漏）
//
// 用法: node tests/normalize-sep.mjs

import { normalize } from '../packages/core/src/normalize.mjs';
import { Engine } from '../packages/core/src/index.mjs';
import path from 'node:path';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

console.log('--- 单个实体内部插值：必须吞 ---');
const SWALLOW = [
  ['138 0013 8000', '13800138000', '手机号分段'],
  ['110101 19900101 1234', '110101199001011234', '证件号分段'],
  ['6222 0212 3456 7890 123', '6222021234567890123', '银行卡分段'],
  ['138-0013-8000', '13800138000', '连字符分隔'],
  ['138　0013　8000', '13800138000', '全角空格'],
];
for (const [input, expected, label] of SWALLOW) {
  const got = normalize(input).text;
  check(`${label} 被吞`, got === expected, `expected=${expected} got=${got}`);
}

console.log('\n--- 两个完整实体相邻：必须保留分隔 ---');
const KEEP = [
  ['110101199001011234 13800138000', '证件号 + 手机号'],
  ['13800138000 110101199001011234', '手机号 + 证件号'],
  ['6222021234567890123 13800138000', '银行卡 + 手机号'],
  ['110101199001011234 6222021234567890123', '证件号 + 银行卡'],
];
for (const [input, label] of KEEP) {
  const got = normalize(input).text;
  check(`${label} 不被合并`, got === input, `got=${got}`);
}

console.log('\n--- 端到端：两个实体都要被识别 ---');
const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });
const sid = engine.registry.createSession();

for (const [input, label] of KEEP) {
  const rd = engine.redact(input, sid, 'n');
  check(`${label} 识别出 2 个实体`, rd.n_replaced === 2,
    `n=${rd.n_replaced} text=${rd.text}`);
  const rs = engine.restore(rd.text, sid, 'n');
  check(`${label} 还原无损`, rs.text === input, `got=${rs.text}`);
}

// 单个实体仍应只识别为 1 个（不能过度切分）
const one = engine.redact('138 0013 8000', sid, 'n');
check('单个分段手机号识别为 1 个实体', one.n_replaced === 1, `n=${one.n_replaced}`);

console.log(`\nNORMALIZE_SEP ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_NORMALIZE_SEP_PASS');