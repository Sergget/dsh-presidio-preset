// ISSUES#2 回归：docProps 文档属性（作者 / 公司 / 标题）必须脱敏。
//
// 行为契约：
//   1. docProps 白名单标签被提取为独立单元（键前缀 docprops:）
//   2. 正文与属性走同一套占位/还原链路
//   3. 时间戳（dcterms:created）、页数等元数据**不得**被破坏
//
// 用法: node tests/doc/docprops.mjs

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { zipSync, unzipSync } from 'fflate';
import { extractXlsx, writeXlsx } from '../../packages/core/src/documents/ooxml.mjs';
import { Engine } from '../../packages/core/src/engine.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();
const tmp = fileURLToPath(new URL('./props-fixture.xlsx', import.meta.url));
const out = fileURLToPath(new URL('./props-out.xlsx', import.meta.url));
const restored = tmp.replace('.xlsx', '-r.xlsx');

let pass = 0;
const failures = [];
const check = (label, ok, detail) => {
  if (ok) { pass += 1; console.log(`PASS ${label}`); }
  else { failures.push(label); console.log(`FAIL ${label}${detail ? ' <- ' + detail : ''}`); }
};

try {
  // 构造含属性 PII 的 xlsx（与真实 docx 同构：docProps 是 OOXML 共通结构）
  const coreXml = '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">'
    + '<dc:title>员工通讯录</dc:title><dc:creator>张伟</dc:creator><dc:subject>内部资料</dc:subject>'
    + '<cp:lastModifiedBy>李四</cp:lastModifiedBy><dcterms:created>2026-01-01T00:00:00Z</dcterms:created></cp:coreProperties>';
  const appXml = '<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    + '<Company>太阳花科技有限公司</Company><Manager>王五</Manager><Pages>1</Pages></Properties>';
  const files = {
    '[Content_Types].xml': enc.encode('<Types/>'),
    'docProps/core.xml': enc.encode(coreXml),
    'docProps/app.xml': enc.encode(appXml),
    'xl/worksheets/sheet1.xml': enc.encode('<?xml version="1.0"?><worksheet><row r="1"><c r="A1" t="inlineStr"><is><t>普通文本 13600136000</t></is></c></row></worksheet>'),
  };
  fs.writeFileSync(tmp, zipSync(files));

  const { units } = extractXlsx(tmp);
  const propUnits = units.filter((u) => u.key.startsWith('docprops:'));
  check('P1 属性单元被提取', propUnits.length === 6, JSON.stringify(propUnits));

  const eng = new Engine({ dbPath: ':memory:' });
  const sid = eng.registry.createSession();
  const unitMap = new Map();
  for (const u of units) {
    const rd = eng.redact(u.text, sid, 'probe');
    if (rd.n_replaced) unitMap.set(u.key, rd.text);
  }
  writeXlsx(tmp, out, unitMap);

  const after = unzipSync(fs.readFileSync(out));
  const core2 = dec.decode(after['docProps/core.xml']);
  const app2 = dec.decode(after['docProps/app.xml']);
  check('P2 creator 已脱敏', core2.includes('PII:PERSON') && !core2.includes('张伟'), core2.slice(-260));
  check('P3 lastModifiedBy 已脱敏', !core2.includes('李四'), '');
  check('P4 company 已脱敏', app2.includes('PII:ORGANIZATION') && !app2.includes('太阳花'), app2.slice(0, 300));
  check('P5 时间戳未被破坏', core2.includes('dcterms:created>2026-01-01T00:00:00Z'), '');
  check('P6 Pages 统计未被破坏', app2.includes('<Pages>1</Pages>'), '');

  // 还原等价
  const unitMapR = new Map();
  for (const u of units) if (unitMap.has(u.key)) unitMapR.set(u.key, u.text);
  writeXlsx(out, restored, unitMapR);
  const coreR = dec.decode(unzipSync(fs.readFileSync(restored))['docProps/core.xml']);
  check('P7 属性可还原', coreR.includes('张伟') && coreR.includes('李四'), '');
} finally {
  for (const p of [tmp, out, restored]) fs.rmSync(p, { force: true });
}

console.log(`\nDOCPROPS ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_DOCPROPS_PASS');
