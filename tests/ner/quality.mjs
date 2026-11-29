// 识别质量双向评估：同时统计误报与漏报，防止"修一个坏一个"。
//
// 背景：误报（FP）和漏报（FN）是跷跷板。只盯一边调阈值，另一边必然恶化。
// 本脚本建立可重复的基线，每次改识别器后重跑，对比两边的变化。
//
// 数据来源：
//   - 误报：testdata_v2/negative/ 的负样本（明确标注"不含 PII"的文本）
//   - 漏报：testdata_v2 语料里的真值清单（若存在 truth/manifest）
//   - 兜底：无真值时，用"人工确认的错误清单"做回归
//
// 用法: node tests/ner/quality.mjs
//      node tests/ner/quality.mjs --verbose   打印全部命中

import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const VERBOSE = process.argv.includes('--verbose');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

const engine = new Engine({
  repoDir: REPO,
  dbPath: ':memory:',
  customRules: path.join(REPO, 'packages/core/rule_libraries/extended-fields.json'),
});

/** 从 docx/xlsx 提取纯文本 */
function fileText(p) {
  const ext = path.extname(p).toLowerCase();
  const z = unzipSync(new Uint8Array(fs.readFileSync(p)));
  if (ext === '.docx') {
    const x = new TextDecoder().decode(z['word/document.xml'] || new Uint8Array());
    return [...x.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('');
  }
  const s = new TextDecoder().decode(z['xl/sharedStrings.xml'] || new Uint8Array());
  if (s) return [...s.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(' ');
  return [...new TextDecoder().decode(z['xl/worksheets/sheet1.xml'] || new Uint8Array())
    .matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(' ');
}

/**
 * 已知误报清单：经过人工确认，这些命中肯定不是对应实体。
 *
 * 分两类维护：
 *   mustNotMatch   —— 决不能命中，命中即回归
 *   knownFp        —— 当前仍会命中，作为"已知债务"，改进后应逐步清零
 */
const MUST_NOT_MATCH = [
  // 公文高频词：不是人名
  { text: '甲方（全称）：安徽省数据资源管理局', type: 'PERSON', word: '全称' },
  { text: '第四条 付款方式：银行转账', type: 'PERSON', word: '付款' },
  { text: '第六条 违约责任任何一方违约，应向对方支付', type: 'PERSON', word: '任何' },
  // 地名：不是人名
  { text: '乙方（盖章）：南京数联智能科技有限公司', type: 'PERSON', word: '南京' },
  { text: '乙方（盖章）：江苏鸿信数据服务有限公司', type: 'PERSON', word: '江苏' },
  // 职称：不是人名
  { text: '公司董事长出席会议', type: 'PERSON', word: '董事长' },
];

/**
 * 必须命中的正样本：真正的人名不能因为过滤而漏掉。
 * 这是防"修误报导致漏报"的护栏。
 */
const MUST_MATCH = [
  { text: '法定代表人：周涛', type: 'PERSON', word: '周涛' },
  { text: '联系人：赵磊    联系电话', type: 'PERSON', word: '赵磊' },
  { text: '评审专家魏明轩、程海燕等专家参加评审', type: 'PERSON', word: '魏明轩' },
  { text: '个人简历姓名：廖海涛    性别：男', type: 'PERSON', word: '廖海涛' },
  { text: '签发人：郭强', type: 'PERSON', word: '郭强' },
  { text: '其他紧急联系人：林峰    关系：兄弟', type: 'PERSON', word: '林峰' },
];

/** 在文本里找某实体的命中 */
function hitsOf(text, type) {
  return engine.analyze(text).filter((e) => e.entity_type === type)
    .map((e) => ({ start: e.start, end: e.end, text: text.slice(e.start, e.end) }));
}

// ── 1. 误报护栏 ────────────────────────────────────────────────────────────
console.log('[误报护栏] 这些词不应被识别为 PERSON');
let fp = 0;
for (const c of MUST_NOT_MATCH) {
  const hits = hitsOf(c.text, c.type);
  const bad = hits.some((h) => h.text === c.word);
  if (bad) fp++;
  check(`"${c.word}" 不误报为 ${c.type}`, !bad,
    bad ? `命中: ${hits.map((h) => h.text).join(',')}` : '');
}

// ── 2. 漏报护栏 ────────────────────────────────────────────────────────────
console.log('\n[漏报护栏] 这些真名必须仍能识别');
let fn = 0;
for (const c of MUST_MATCH) {
  const hits = hitsOf(c.text, c.type);
  const ok = hits.some((h) => h.text.includes(c.word) || c.word.includes(h.text));
  if (!ok) fn++;
  check(`"${c.word}" 仍能识别`, ok, ok ? '' : `实际命中: ${hits.map((h) => h.text).join(',') || '无'}`);
}

// ── 3. 真实语料整体统计 ────────────────────────────────────────────────────
console.log('\n[真实语料统计]');
const files = [];
for (const d of ['contract', 'official', 'resume', 'report', 'payroll', 'contacts']) {
  const dir = path.join(REPO, 'testdata_v2', d);
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) if (/\.(docx|xlsx)$/.test(f)) files.push(path.join(dir, f));
}

const typeCount = {};
const personWords = {};
let totalEnts = 0;
for (const f of files) {
  const text = fileText(f);
  if (!text.trim()) continue;
  for (const e of engine.analyze(text)) {
    typeCount[e.entity_type] = (typeCount[e.entity_type] || 0) + 1;
    totalEnts++;
    if (e.entity_type === 'PERSON') {
      const w = text.slice(e.start, e.end);
      personWords[w] = (personWords[w] || 0) + 1;
    }
  }
}

console.log(`  语料 ${files.length} 份，实体 ${totalEnts} 个`);
console.log('  类型分布:');
for (const [t, c] of Object.entries(typeCount).sort((a, b) => b[1] - a[1])) {
  console.log(`    ${t.padEnd(18)} ${String(c).padStart(4)}`);
}

if (VERBOSE) {
  console.log('\n  PERSON 全部命中（按频次）:');
  for (const [w, c] of Object.entries(personWords).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${String(c).padStart(3)}× ${w}`);
  }
}

// ── 4. 数值快照 ────────────────────────────────────────────────────────────
console.log('\n[快照] 用于跨版本对比');
const snapshot = {
  corpusFiles: files.length,
  totalEntities: totalEnts,
  personCount: typeCount.PERSON || 0,
  distinctPersons: Object.keys(personWords).length,
  fpGuards: fp,
  fnGuards: fn,
};
console.log(`  ${JSON.stringify(snapshot)}`);

console.log(`\nQUALITY ${pass} passed, ${failures.length} failed`);
console.log(`  误报护栏失败: ${fp} / ${MUST_NOT_MATCH.length}`);
console.log(`  漏报护栏失败: ${fn} / ${MUST_MATCH.length}`);
console.log(`  PERSON 去重后 ${Object.keys(personWords).length} 种 / 共 ${typeCount.PERSON || 0} 次`);

if (failures.length) {
  console.log('\n失败项:');
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_QUALITY_PASS');
