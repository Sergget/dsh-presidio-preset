// 只读格式测试：.pdf / .doc / .xls 能提取到文本并识别 PII，且明确标记不可回写。
//
// 用法: node tests/doc/readonly.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractUnits, READ_ONLY_EXTS, READ_ONLY_NOTES } from '../../packages/core/src/documents/index.mjs';
import { writeUnits } from '../../packages/core/src/documents/index.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-ro-'));
try {
  // 1. 三种只读格式都必须声明「不可回写」且有说明
  for (const ext of READ_ONLY_EXTS) {
    check(`${ext} 有提取置信度说明`, typeof READ_ONLY_NOTES[ext] === 'string' && READ_ONLY_NOTES[ext].length > 0);
  }

  // 2. 造一个最小 PDF（含文本层），验证能提取并识别
  //    手写最小 PDF：一页、一段文本
  const pdfText = 'Zhang Wei 110101199001011234 13800138000';
  const objects = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length ${pdfText.length + 40}>>stream\nBT /F1 12 Tf 72 720 Td (${pdfText}) Tj ET\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (const o of objects) { offsets.push(pdf.length); pdf += `${o}\n`; }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;

  const pdfPath = path.join(tmp, 'doc.pdf');
  fs.writeFileSync(pdfPath, pdf, 'latin1');

  console.log('\n[.pdf]');
  const pdfRes = await extractUnits(pdfPath);
  check('pdf 标记为只读', pdfRes.writable === false);
  check('pdf 有 note 说明', typeof pdfRes.note === 'string' && pdfRes.note.length > 0);
  check('pdf 提取到文本单元', pdfRes.units.length > 0, `units=${pdfRes.units.length}`);
  if (pdfRes.units.length) {
    const joined = pdfRes.units.map((u) => u.text).join('\n');
    check('pdf 文本含证件号', joined.includes('110101199001011234'), `got=${joined.slice(0, 80)}`);
    const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });
    const sid = engine.registry.createSession();
    let hits = 0;
    for (const u of pdfRes.units) hits += engine.redact(u.text, sid, 'pdf').n_replaced;
    check('pdf 能识别出 PII', hits > 0, `hit=${hits}`);
  }

  // 3. 只读格式回写必须明确拒绝，不能静默产出坏文件
  console.log('\n[只读格式拒绝回写]');
  for (const ext of READ_ONLY_EXTS) {
    const p = path.join(tmp, `x${ext}`);
    fs.writeFileSync(p, 'stub');
    let threw = false;
    try { await writeUnits(p, path.join(tmp, `out${ext}`), new Map()); } catch { threw = true; }
    check(`${ext} 回写被拒绝`, threw);
  }

  // 4. 非法 .xls 应被拒绝，而不是静默返回垃圾或产出坏文件。
  //    .xls 现在走 SheetJS 可写路径（不再是只读），校验交给 SheetJS 的解析器。
  console.log('\n[.xls 非法输入]');
  const badXls = path.join(tmp, 'bad.xls');
  fs.writeFileSync(badXls, 'this is not an xls file');
  let rejected = false;
  try {
    const r = await extractUnits(badXls);
    // 若解析器没抛错，至少要确保没产出任何单元（不能把垃圾当内容）
    rejected = r.units.length === 0;
  } catch {
    rejected = true;
  }
  check('非法 .xls 被拒绝或返回空单元', rejected);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_READONLY ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_READONLY_PASS');