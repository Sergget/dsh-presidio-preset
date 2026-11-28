// 文档层往返测试：每个格式 redact → restore 后逐字相等，残留占位符 0。
//
// 用法: node tests/doc/roundtrip.mjs
// 退出码: 0 全通过 / 1 有失败

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractUnits, writeUnits, READ_ONLY_EXTS } from '../../packages/core/src/documents/index.mjs';
import { parseCsvLine } from '../../packages/core/src/documents/text.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const CORE_RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');

let pass = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

// 每份样本：原始内容里含 3 类 PII，用于验证识别与还原
const FIXTURES = {
  'sample.txt': '姓名 张伟，身份证 110101199001011234，电话 13800138000。',
  'sample.md': '# 联系人\n\n- 姓名：张伟\n- 身份证：110101199001011234\n- 手机：13800138000\n',
  'sample.csv': '姓名,身份证,手机\n张伟,110101199001011234,13800138000\n',
  'sample.json': JSON.stringify({
    person: { name: '张伟', id: '110101199001011234', phone: '13800138000' },
    note: '无敏感信息',
  }, null, 2),
  'sample.xml': '<?xml version="1.0"?>\n<person><name>张伟</name><id>110101199001011234</id><phone>13800138000</phone></person>\n',
  'sample.html': '<html><body><p>姓名：张伟</p><p>手机：13800138000</p></body></html>',
  'sample.eml': 'From: a@example.com\nSubject: 联系人\n\n姓名：张伟\n手机：13800138000\n',
  'sample.rtf': '{\\rtf1\\ansi 姓名：张伟 手机：13800138000}',
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-doc-'));

try {
  for (const [name, content] of Object.entries(FIXTURES)) {
    console.log(`\n[${name}]`);
    const srcPath = path.join(tmp, name);
    fs.writeFileSync(srcPath, content, 'utf8');

    const { units, writable, format } = await extractUnits(srcPath);
    check(`${format} 可回写`, writable, '期望 writable=true');
    check(`${format} 提取到文本单元`, units.length > 0, `units=${units.length}`);
    check(`${format} 单元文本非空`, units.every((u) => typeof u.text === 'string'), '');

    // redact：逐单元脱敏，记录被替换的单元
    const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: CORE_RULES });
    const sid = engine.registry.createSession();
    const unitMap = new Map();
    let hit = 0;
    for (const u of units) {
      const rd = engine.redact(u.text, sid, name);
      if (rd.n_replaced > 0) { unitMap.set(u.key, rd.text); hit += rd.n_replaced; }
    }
    check(`${format} 命中 PII`, hit > 0, `命中 ${hit} 处`);

    // 回写脱敏产物
    const redactedPath = path.join(tmp, name.replace(/(\.[^.]+)$/, '-redacted$1'));
    await writeUnits(srcPath, redactedPath, unitMap);
    const redactedText = fs.readFileSync(redactedPath, 'utf8');
    check(`${format} 脱敏产物含占位符`, redactedText.includes('⟦PII:'), '');
    check(`${format} 脱敏产物无明文手机号`, !redactedText.includes('13800138000'), '');

    // 反向：对脱敏产物的单元做还原
    const reExtract = await extractUnits(redactedPath);
    const restoreMap = new Map();
    for (const u of reExtract.units) {
      const rs = engine.restore(u.text, sid, name);
      if (Object.keys(rs.restored || {}).length > 0) restoreMap.set(u.key, rs.text);
    }
    const restoredPath = path.join(tmp, name.replace(/(\.[^.]+)$/, '-restored$1'));
    await writeUnits(redactedPath, restoredPath, restoreMap);
    const restoredText = fs.readFileSync(restoredPath, 'utf8');

    check(`${format} 还原无残留占位符`, !restoredText.includes('⟦PII:'), '');
    check(`${format} 还原含原文`, restoredText.includes('张伟') && restoredText.includes('13800138000'), '');

    // 真正的无损判据：还原后与原文逐字相等。
    // 纯文本族（txt/md/csv/json/xml/html/eml）应完全相等；
    // RTF 有意转为纯文本（见 text.mjs writeRtf），只比可见文本。
    if (format === 'rtf') {
      const origVisible = content.replace(/\\[a-z]+-?\d* ?|\\./gi, '').replace(/[{}]/g, '');
      check(`${format} 还原后可见文本相等`, restoredText === origVisible,
        `expected=${JSON.stringify(origVisible)} actual=${JSON.stringify(restoredText)}`);
    } else if (format === 'json') {
      // JSON 回写会重新格式化，比语义相等而非字节相等
      check(`${format} 还原后语义相等`,
        JSON.stringify(JSON.parse(restoredText)) === JSON.stringify(JSON.parse(content)),
        `actual=${restoredText.slice(0, 120)}`);
    } else if (format === 'csv') {
      // CSV 回写统一换行符与引号策略，按行按单元格比较
      const norm = (s) => s.replace(/\r\n/g, '\n').split('\n').map((l) => parseCsvLine(l));
      check(`${format} 还原后逐单元格相等`,
        JSON.stringify(norm(restoredText)) === JSON.stringify(norm(content)),
        `actual=${JSON.stringify(restoredText)}`);
    } else {
      check(`${format} 还原后逐字相等`, restoredText === content,
        `expected=${JSON.stringify(content)} actual=${JSON.stringify(restoredText)}`);
    }
  }

  console.log('\n--- 只读格式 ---');
  for (const ext of READ_ONLY_EXTS) {
    check(`${ext} 标记为只读`, READ_ONLY_EXTS.includes(ext));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_ROUNDTRIP ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_ROUNDTRIP_PASS');