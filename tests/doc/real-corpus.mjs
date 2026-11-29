// 真实语料测试：用 testdata_v2/ 的真实 Office 文档验证文档层。
//
// 与 ooxml.mjs 的区别：那里是手工构造的最小 OOXML，只能证明"逻辑正确"；
// 这里是代码生成器产出的真实文档（含表格、多段落、真实版式），能暴露
// 真实结构带来的问题（命名空间变体、自闭合标签、属性顺序等）。
//
// 语料在 .gitignore 内，不存在时跳过并明确说明——不静默通过。
//
// 用法: node tests/doc/real-corpus.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractUnits, writeUnits } from '../../packages/core/src/documents/index.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');
const CORPUS = path.join(REPO, 'testdata_v2');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

/** 递归收集指定扩展名的文件。 */
function collect(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (exts.includes(path.extname(p).toLowerCase())) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

if (!fs.existsSync(CORPUS)) {
  console.log('SKIP: testdata_v2/ 不存在（该目录在 .gitignore 内，需本地生成）');
  console.log('真实语料测试已跳过——这不是通过，只是没有素材');
  process.exit(0);
}

const files = collect(CORPUS, ['.docx', '.xlsx', '.pptx']);
if (!files.length) {
  console.log('SKIP: testdata_v2/ 下没有 Office 文档');
  process.exit(0);
}

console.log(`找到 ${files.length} 份真实文档：`);
const byExt = {};
for (const f of files) {
  const e = path.extname(f);
  byExt[e] = (byExt[e] || 0) + 1;
}
console.log('  ' + Object.entries(byExt).map(([k, v]) => `${k} × ${v}`).join(', '));

const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-real-'));

try {
  let processed = 0;
  let failed = 0;
  let totalHits = 0;
  let totalRestored = 0;
  const perFile = [];

  for (const file of files) {
    const rel = path.relative(CORPUS, file);
    const sid = engine.registry.createSession();
    try {
      const { units, writable } = await extractUnits(file);
      if (!writable) { perFile.push({ rel, skipped: 'readonly' }); continue; }
      if (!units.length) { perFile.push({ rel, skipped: 'no text units' }); continue; }

      // 脱敏
      const unitMap = new Map();
      const counters = {};
      let hits = 0;
      for (const u of units) {
        const rd = engine.redact(u.text, sid, file, counters);
        if (rd.n_replaced) { unitMap.set(u.key, rd.text); hits += rd.n_replaced; }
      }

      const red = path.join(tmp, `${processed}${path.extname(file)}`);
      await writeUnits(file, red, unitMap);

      // 还原
      const reExtracted = await extractUnits(red);
      const back = new Map();
      let restored = 0;
      for (const u of reExtracted.units) {
        const rs = engine.restore(u.text, sid, file);
        const n = Object.keys(rs.restored || {}).length;
        if (n) { back.set(u.key, rs.text); restored += n; }
      }
      const rest = path.join(tmp, `${processed}-r${path.extname(file)}`);
      await writeUnits(red, rest, back);

      processed++;
      totalHits += hits;
      totalRestored += restored;
      perFile.push({ rel, hits, restored, units: units.length });
    } catch (e) {
      failed++;
      perFile.push({ rel, error: e.message });
    }
  }

  console.log('\n[批量处理结果]');
  check('全部文件处理成功', failed === 0,
    perFile.filter((f) => f.error).map((f) => `${f.rel}: ${f.error}`).join('; '));
  check('有文件被实际处理', processed > 0, `processed=${processed}`);
  check('累计脱敏命中 > 0', totalHits > 0, `hits=${totalHits}`);

  console.log('\n[还原完整性]');
  // 脱敏与还原数量应一致（每个占位符都被还原）
  check('还原数量与脱敏数量一致', totalRestored === totalHits,
    `脱敏 ${totalHits} / 还原 ${totalRestored}`);

  const restoredMismatch = perFile.filter((f) => !f.error && !f.skipped && f.hits !== f.restored);
  check('单文件脱敏/还原配对', restoredMismatch.length === 0,
    restoredMismatch.map((f) => `${f.rel}: ${f.hits}->${f.restored}`).join('; '));

  // 输出统计
  console.log('\n[逐文件统计（前 10）]');
  for (const f of perFile.slice(0, 10)) {
    if (f.error) console.log(`  ${f.rel}: 失败 ${f.error}`);
    else if (f.skipped) console.log(`  ${f.rel}: 跳过（${f.skipped}）`);
    else console.log(`  ${f.rel}: ${f.units} 单元, 脱敏 ${f.hits}, 还原 ${f.restored}`);
  }

  const skipped = perFile.filter((f) => f.skipped);
  if (skipped.length) {
    console.log(`\n跳过 ${skipped.length} 个：${skipped.map((f) => f.rel).join(', ')}`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_REAL_CORPUS ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_REAL_CORPUS_PASS');