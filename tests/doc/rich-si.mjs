// ISSUES#5 配套回归：xlsx 富文本（多 run 的 <si> / <is>）提取与回写。
//
// 行为契约：
//   1. sharedStrings 的富文本 <si><r><t>…</t></r><r><t>…</t></r></si> 要按整单元拼接后识别
//   2. inlineStr 的 <is><r><t> 同样处理
//   3. 回写时把整段替换结果写进首个 <t>，其余 <t> 清空——不能残留原文，也不能留下多余文本
//   4. 普通单 <t> 不回归
//
// 背景：真实文档的姓名+手机号常被拆进两个 run（一个单元格里换了字体），
// 逐 <t> 处理会把实体切碎，导致全部漏检。
//
// 用法: node tests/doc/rich-si.mjs

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { zipSync, unzipSync } from 'fflate';
import { extractXlsx, writeXlsx } from '../../packages/core/src/documents/ooxml.mjs';
import { Engine } from '../../packages/core/src/engine.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();
const tmp = fileURLToPath(new URL('./rich-fixture.xlsx', import.meta.url));
const out = fileURLToPath(new URL('./rich-fixture-out.xlsx', import.meta.url));
const restoredOut = fileURLToPath(new URL('./rich-fixture-restored.xlsx', import.meta.url));

let pass = 0;
const failures = [];
const check = (label, ok, detail) => {
  if (ok) { pass += 1; console.log(`PASS ${label}`); }
  else { failures.push(label); console.log(`FAIL ${label}${detail ? ' <- ' + detail : ''}`); }
};

/** 造一份只有一个单元格的 xlsx */
const mk = (files) => fs.writeFileSync(tmp, zipSync({
  '[Content_Types].xml': enc.encode('<Types/>'),
  ...files,
}));

try {
  const eng = new Engine({ dbPath: ':memory:' });
  const sid = eng.registry.createSession();

  // ── 用例 1：sharedStrings 富文本 ──
  mk({
    'xl/sharedStrings.xml': enc.encode('<?xml version="1.0"?><sst count="1" uniqueCount="1"><si><r><t>张伟</t></r><r><t>13800138000</t></r></si></sst>'),
    'xl/worksheets/sheet1.xml': enc.encode('<?xml version="1.0"?><worksheet><row r="1"><c r="A1" t="s"><v>0</v></c></row></worksheet>'),
  });
  const { units } = extractXlsx(tmp);
  check('S1a 富文本提取含手机号', units.length === 1 && units[0].text.includes('13800138000'), JSON.stringify(units));

  const rd = eng.redact(units[0].text, sid, 'probe');
  writeXlsx(tmp, out, new Map([[units[0].key, rd.text]]));
  const afterShared = dec.decode(unzipSync(fs.readFileSync(out))['xl/sharedStrings.xml']);
  check('S1b 回写无原文残留', !afterShared.includes('张伟') && !afterShared.includes('13800138000'), afterShared);

  // 还原：占位符→原文
  writeXlsx(out, restoredOut, new Map([[units[0].key, units[0].text]]));
  const afterRestore = dec.decode(unzipSync(fs.readFileSync(restoredOut))['xl/sharedStrings.xml']);
  check('S1c 还原后内容等价', afterRestore.includes('张伟') && afterRestore.includes('13800138000'), afterRestore);

  // ── 用例 2：inlineStr 富文本（<is> 内多 <t>）──
  mk({
    'xl/worksheets/sheet1.xml': enc.encode('<?xml version="1.0"?><worksheet><row r="1"><c r="A1" t="inlineStr"><is><r><t>李四</t></r><r><t>13900139000</t></r></is></c></row></worksheet>'),
  });
  const r2 = extractXlsx(tmp);
  check('S2a inline 富文本提取', r2.units.length === 1 && r2.units[0].text.includes('13900139000'), JSON.stringify(r2.units));
  const rd2 = eng.redact(r2.units[0].text, sid, 'probe');
  writeXlsx(tmp, out, new Map([[r2.units[0].key, rd2.text]]));
  const after2 = dec.decode(unzipSync(fs.readFileSync(out))['xl/worksheets/sheet1.xml']);
  // 整段替换结果必须落在首个 <t>，其余 <t> 清空（不能残留号码，也不能重复文本）
  check('S2b inline 回写无号码残留', !after2.includes('13900139000') && after2.includes('PII:PHONE_NUMBER') && /<t><\/t>/.test(after2), after2);

  // ── 用例 3：普通单 <t> 不回归 ──
  mk({
    'xl/sharedStrings.xml': enc.encode('<?xml version="1.0"?><sst count="1" uniqueCount="1"><si><t>王五 13700137000</t></si></sst>'),
    'xl/worksheets/sheet1.xml': enc.encode('<?xml version="1.0"?><worksheet><row r="1"><c r="A1" t="s"><v>0</v></c></row></worksheet>'),
  });
  const r3 = extractXlsx(tmp);
  const rd3 = eng.redact(r3.units[0].text, sid, 'probe');
  writeXlsx(tmp, out, new Map([[r3.units[0].key, rd3.text]]));
  const after3 = dec.decode(unzipSync(fs.readFileSync(out))['xl/sharedStrings.xml']);
  check('S3 普通 <t> 不回归', !after3.includes('13700137000') && after3.includes('PII:'), after3);
} finally {
  for (const p of [tmp, out, restoredOut]) fs.rmSync(p, { force: true });
}

console.log(`\nRICH_SI ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_RICH_SI_PASS');
