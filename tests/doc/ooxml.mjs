// OOXML 往返与保真测试：docx / xlsx / pptx
//
// 重点覆盖 docx 的 run 拆分——Word 会按格式把一段文字切成多个 <w:r>，
// 直接逐 run 匹配会漏检，必须跨 run 拼接后才能命中。
//
// 用法: node tests/doc/ooxml.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync } from 'fflate';
import { extractUnits, writeUnits } from '../../packages/core/src/documents/index.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const CORE_RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

// ── 造一份最小但结构合法的 docx ─────────────────────────────────────────────
const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

/**
 * 生成 document.xml。
 * split=true 时把"张伟"拆进两个 run，模拟 Word 按格式切分的行为。
 */
function documentXml(split) {
  const personRuns = split
    ? '<w:r><w:rPr><w:b/></w:rPr><w:t>张</w:t></w:r><w:r><w:t>伟</w:t></w:r>'
    : '<w:r><w:t>张伟</w:t></w:r>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>姓名：</w:t></w:r>${personRuns}</w:p>
<w:p><w:r><w:t>身份证：110101199001011234</w:t></w:r></w:p>
<w:p><w:r><w:t>无敏感信息的一段</w:t></w:r></w:p>
</w:body></w:document>`;
}

function makeDocx(outPath, split) {
  fs.writeFileSync(outPath, zipSync({
    '[Content_Types].xml': enc.encode(CONTENT_TYPES),
    '_rels/.rels': enc.encode(RELS),
    'word/document.xml': enc.encode(documentXml(split)),
  }));
}

// ── 造一份最小 xlsx ─────────────────────────────────────────────────────────
const XLSX_SHARED = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">
<si><t>姓名</t></si><si><t>张伟</t></si><si><t>张伟的身份证110101199001011234</t></si>
</sst>`;

const XLSX_WB = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="S1" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>`;

function makeXlsx(outPath) {
  fs.writeFileSync(outPath, zipSync({
    '[Content_Types].xml': enc.encode(CONTENT_TYPES),
    '_rels/.rels': enc.encode(RELS),
    'xl/sharedStrings.xml': enc.encode(XLSX_SHARED),
    'xl/workbook.xml': enc.encode(XLSX_WB),
  }));
}

// ── 造一份最小 pptx ─────────────────────────────────────────────────────────
const PPTX_SLIDE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<p:cSld><p:spTree><p:sp><p:txBody>
<a:p><a:r><a:t>汇报人：张伟</a:t></a:r></a:p>
<a:p><a:r><a:t>手机 13800138000</a:t></a:r></a:p>
</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;

function makePptx(outPath) {
  fs.writeFileSync(outPath, zipSync({
    '[Content_Types].xml': enc.encode(CONTENT_TYPES),
    '_rels/.rels': enc.encode(RELS),
    'ppt/slides/slide1.xml': enc.encode(PPTX_SLIDE),
  }));
}

// ── 通用往返流程 ────────────────────────────────────────────────────────────
async function roundtrip(label, srcPath, expectHit, expectOriginal) {
  console.log(`\n[${label}]`);
  const { units, writable } = await extractUnits(srcPath);
  check(`${label} 可回写`, writable);
  check(`${label} 提取到单元`, units.length > 0, `units=${units.length}`);

  const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: CORE_RULES });
  const sid = engine.registry.createSession();
  const unitMap = new Map();
  let hits = 0;
  for (const u of units) {
    const rd = engine.redact(u.text, sid, label);
    if (rd.n_replaced > 0) { unitMap.set(u.key, rd.text); hits += rd.n_replaced; }
  }
  check(`${label} 命中 PII (${expectHit})`, hits > 0, `命中 ${hits}`);

  const redacted = srcPath.replace(/(\.[^.]+)$/, '-redacted$1');
  await writeUnits(srcPath, redacted, unitMap);

  // 脱敏产物的 zip 结构必须与源一致（条目名集合相同）
  const srcEntries = Object.keys(unzipSync(new Uint8Array(fs.readFileSync(srcPath)))).sort();
  const redEntries = Object.keys(unzipSync(new Uint8Array(fs.readFileSync(redacted)))).sort();
  check(`${label} zip 条目未增减`, JSON.stringify(srcEntries) === JSON.stringify(redEntries),
    `src=${srcEntries.join(',')} red=${redEntries.join(',')}`);

  // 脱敏产物里不能再有明文
  const redXml = Object.entries(unzipSync(new Uint8Array(fs.readFileSync(redacted))))
    .filter(([n]) => n.endsWith('.xml'))
    .map(([, b]) => dec.decode(b)).join('\n');
  check(`${label} 脱敏后无明文手机号`, !redXml.includes('13800138000'));
  check(`${label} 脱敏后有占位符`, redXml.includes('⟦PII:'));

  // 还原
  const re = await extractUnits(redacted);
  const back = new Map();
  for (const u of re.units) {
    const rs = engine.restore(u.text, sid, label);
    if (Object.keys(rs.restored || {}).length) back.set(u.key, rs.text);
  }
  const restored = srcPath.replace(/(\.[^.]+)$/, '-restored$1');
  await writeUnits(redacted, restored, back);

  const restXml = Object.entries(unzipSync(new Uint8Array(fs.readFileSync(restored))))
    .filter(([n]) => n.endsWith('.xml'))
    .map(([, b]) => dec.decode(b)).join('\n');
  check(`${label} 还原无残留占位符`, !restXml.includes('⟦PII:'));
  check(`${label} 还原含原文`, expectOriginal.every((s) => restXml.includes(s)), `缺: ${expectOriginal.filter((s) => !restXml.includes(s)).join(",")}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-ooxml-'));
try {
  // 普通 docx
  const d1 = path.join(tmp, 'plain.docx');
  makeDocx(d1, false);
  await roundtrip('docx', d1, '张伟+身份证', ['张伟', '110101199001011234']);

  // 关键用例：run 拆分
  const d2 = path.join(tmp, 'split.docx');
  makeDocx(d2, true);
  console.log('\n[docx run 拆分]');
  const { units: splitUnits } = await extractUnits(d2);
  const personUnit = splitUnits.find((u) => u.key === 'doc:para:0');
  check('run 拆分后仍拼出完整"张伟"',
    personUnit && personUnit.text.includes('张伟'),
    `unit=${JSON.stringify(personUnit)}`);
  await roundtrip('docx-split', d2, '跨 run 的人名', ['张伟', '110101199001011234']);

  // xlsx
  const x = path.join(tmp, 'book.xlsx');
  makeXlsx(x);
  await roundtrip('xlsx', x, '共享字符串', ['张伟', '110101199001011234']);

  // pptx
  const p = path.join(tmp, 'deck.pptx');
  makePptx(p);
  await roundtrip('pptx', p, '幻灯片文本', ['张伟', '13800138000']);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_OOXML ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_OOXML_PASS');