// 格式保真测试：脱敏回写后，原文件的非文本结构与样式必须原样保留。
//
// 这是"原位替换"方案相对"重写段落"方案的核心优势，必须能验证住。
//
// 用法: node tests/doc/fidelity.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync } from 'fflate';
import { extractUnits, writeUnits } from '../../packages/core/src/documents/index.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

const CT = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
const RELS = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`;

// 含丰富样式的 docx：加粗、斜体、字号、段落对齐、表格
const STYLED_DOC = `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p w:rsidR="00112233"><w:pPr><w:jc w:val="center"/><w:rPr><w:sz w:val="32"/></w:rPr></w:pPr>
<w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>姓名：张伟</w:t></w:r></w:p>
<w:p><w:pPr><w:ind w:firstLine="420"/></w:pPr><w:r><w:t>电话 13800138000</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>身份证 110101199001011234</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-fidelity-'));
try {
  const src = path.join(tmp, 'styled.docx');
  fs.writeFileSync(src, zipSync({
    '[Content_Types].xml': enc.encode(CT),
    '_rels/.rels': enc.encode(RELS),
    'word/document.xml': enc.encode(STYLED_DOC),
    // 额外的非文本部件：脱敏不应触碰它们
    'word/styles.xml': enc.encode('<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'),
    'word/theme/theme1.xml': enc.encode('<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>'),
  }));

  const { units } = await extractUnits(src);
  console.log(`\n[styled.docx] 提取 ${units.length} 个单元`);

  const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });
  const sid = engine.registry.createSession();
  const map = new Map();
  for (const u of units) {
    const rd = engine.redact(u.text, sid, 'f');
    if (rd.n_replaced) map.set(u.key, rd.text);
  }
  check('命中样式段落里的 PII', map.size > 0, `map.size=${map.size}`);

  const out = path.join(tmp, 'styled-redacted.docx');
  await writeUnits(src, out, map);

  const srcZip = unzipSync(new Uint8Array(fs.readFileSync(src)));
  const outZip = unzipSync(new Uint8Array(fs.readFileSync(out)));
  const outDoc = dec.decode(outZip['word/document.xml']);

  // 1. 非文本部件必须逐字节不变
  for (const part of ['word/styles.xml', 'word/theme/theme1.xml', '[Content_Types].xml', '_rels/.rels']) {
    check(`非文本部件 ${part} 未变`,
      Buffer.compare(Buffer.from(srcZip[part]), Buffer.from(outZip[part])) === 0);
  }

  // 2. 段落级样式属性必须保留
  check('保留段落对齐 jc', outDoc.includes('<w:jc w:val="center"/>'));
  check('保留段落缩进 ind', outDoc.includes('<w:ind w:firstLine="420"/>'));
  check('保留段落属性 rsidR', outDoc.includes('w:rsidR="00112233"'));
  check('保留 run 的加粗+斜体', outDoc.includes('<w:b/><w:i/>'));
  check('保留 run 的字号 sz', outDoc.includes('<w:sz w:val="32"/>'));
  check('保留 run 的颜色 color', outDoc.includes('<w:color w:val="FF0000"/>'));

  // 3. 表格结构必须还在
  check('保留表格结构 w:tbl', outDoc.includes('<w:tbl>') && outDoc.includes('<w:tc>'));
  check('表格单元格内容已脱敏', !outDoc.includes('110101199001011234') && outDoc.includes('⟦PII:ID_NUMBER'));

  // 4. 段落数不变（不能凭空增删段落）
  const countParas = (xml) => (xml.match(/<w:p\b/g) || []).length;
  check('段落数量未变', countParas(STYLED_DOC) === countParas(outDoc),
    `src=${countParas(STYLED_DOC)} out=${countParas(outDoc)}`);

  // 5. run 数量不变（回写不能增删 run，只清空其文本）
  const countRuns = (xml) => (xml.match(/<w:r>/g) || []).length;
  check('run 数量未变', countRuns(STYLED_DOC) === countRuns(outDoc),
    `src=${countRuns(STYLED_DOC)} out=${countRuns(outDoc)}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_FIDELITY ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_FIDELITY_PASS');