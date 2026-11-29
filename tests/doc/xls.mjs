// .xls（BIFF8）读写测试。
//
// 背景：该格式曾因 SheetJS CDN 不可达而列为只读（D3 降级）。2026-11-29 网络恢复后，
// 通过代理下载到 xlsx-0.20.3 并固化到 vendor/，恢复回写能力。
// 本测试验证：能读、能改、能写回、未触碰的单元格保持不变。
//
// 用法: node tests/doc/xls.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractUnits, writeUnits, READ_ONLY_EXTS } from '../../packages/core/src/documents/index.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

const XLSX = (await import('xlsx')).default;

/**
 * 造一份含 PII 的 .xls。
 * 注意要覆盖多种单元格形态：字符串、数字、公式、空单元格。
 *
 * SheetJS 只写 !ref 范围内的单元格，超出范围的会被静默丢弃。
 * 这里放了 E 列的公式单元格，所以必须手动把 ref 扩到 E。
 */
function makeXls(outPath) {
  const aoa = [
    ['姓名', '身份证', '电话', '金额'],
    ['张伟', '110101199001011234', '13800138000', 12345],
    ['李四', '110101199002022345', '13900139000', 678],
    ['合计', '', '', 13023],
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  // 放一个公式单元格，验证回写不会破坏它
  ws['E2'] = { t: 'n', f: 'SUM(D2:D3)', v: 13023 };
  // 关键：aoa 只生成 A1:D4 的 ref，E 列会被写出时丢弃，必须扩展
  ws['!ref'] = 'A1:E4';
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '工资表');
  const buf = XLSX.write(wb, { bookType: 'biff8', type: 'buffer' });
  fs.writeFileSync(outPath, buf);
}

/** 读回整表为二维数组，便于断言。 */
function readAoa(filePath) {
  const wb = XLSX.read(fs.readFileSync(filePath), { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return { rows: XLSX.utils.sheet_to_json(ws, { header: 1, raw: false }), ws, sheetNames: wb.SheetNames };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-xls-'));
try {
  console.log('\n[.xls 不再只读]');
  check('.xls 不在只读名单', !READ_ONLY_EXTS.includes('.xls'), READ_ONLY_EXTS.join(','));

  const src = path.join(tmp, 'payroll.xls');
  makeXls(src);
  check('样本已生成', fs.existsSync(src) && fs.statSync(src).size > 0);

  const { units, writable } = await extractUnits(src);
  console.log('\n[读取]');
  check('标记为可写', writable === true);
  check('提取到文本单元', units.length > 0, `units=${units.length}`);
  const texts = units.map((u) => u.text).join('|');
  check('含姓名', texts.includes('张伟'));
  check('含证件号', texts.includes('110101199001011234'));
  check('含手机号', texts.includes('13800138000'));
  check('数字单元格未纳入', !texts.includes('12345'), '数字不参与文本脱敏');
  check('空单元格未纳入', units.every((u) => u.text.trim().length > 0));

  console.log('\n[脱敏]');
  const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });
  const sid = engine.registry.createSession();
  const map = new Map();
  let hits = 0;
  for (const u of units) {
    const rd = engine.redact(u.text, sid, 'x');
    if (rd.n_replaced) { map.set(u.key, rd.text); hits += rd.n_replaced; }
  }
  check('命中 PII', hits > 0, `hits=${hits}`);

  const red = path.join(tmp, 'payroll-redacted.xls');
  await writeUnits(src, red, map);
  check('产物存在', fs.existsSync(red));

  console.log('\n[回写验证]');
  const { rows: redRows, ws: redWs, sheetNames } = readAoa(red);
  check('工作表名保留', sheetNames.includes('工资表'), sheetNames.join(','));
  check('行数不变', redRows.length === 4, `rows=${redRows.length}`);
  const redFlat = redRows.flat().join('|');
  check('姓名已脱敏', !redFlat.includes('张伟') && redFlat.includes('⟦PII:PERSON'));
  check('证件号已脱敏', !redFlat.includes('110101199001011234'));
  check('手机号已脱敏', !redFlat.includes('13800138000'));
  check('数字单元格保留', redFlat.includes('12345'), redFlat);
  // 已知限制：SheetJS community 版不写公式，写回后公式丢失只剩计算值。
  // 这里断言"值保留"，不假装公式还在——如实记录限制。
  check('公式计算结果保留（公式本身按库限制丢失）',
    redWs.E2 && redWs.E2.v === 13023,
    JSON.stringify(redWs.E2));
  check('表头未受影响', redRows[0].join(',').includes('姓名'));

  console.log('\n[还原往返]');
  const back = new Map();
  const { units: reUnits } = await extractUnits(red);
  for (const u of reUnits) {
    let n = 0;
    const t = u.text.replace(/⟦PII:[A-Z_]+:\d+⟧/g, (ph) => {
      const o = Object.entries(engine.registry.getRestoreMap(sid, 'x'))
        .find(([, v]) => v === ph);
      if (!o) return ph;
      n++; return o[0];
    });
    if (n) back.set(u.key, t);
  }
  // 用引擎原生的映射还原更可靠
  const back2 = new Map();
  for (const u of reUnits) {
    const rs = engine.restore(u.text, sid, 'x');
    if (Object.keys(rs.restored || {}).length) back2.set(u.key, rs.text);
  }
  const restored = path.join(tmp, 'payroll-restored.xls');
  await writeUnits(red, restored, back2);
  const { rows: backRows } = readAoa(restored);
  const backFlat = backRows.flat().join('|');
  check('还原含姓名', backFlat.includes('张伟'), backFlat.slice(0, 120));
  check('还原含证件号', backFlat.includes('110101199001011234'));
  check('还原含手机号', backFlat.includes('13800138000'));
  check('还原无残留占位符', !backFlat.includes('⟦PII:'));
  check('还原后行数与原文一致', backRows.length === 4, `rows=${backRows.length}`);
  check('还原后数值一致', backFlat.includes('12345') && backFlat.includes('13023'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_XLS ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_XLS_PASS');