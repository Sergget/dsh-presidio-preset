// CLI 集成测试：真实调用子进程，验证 redact / restore / scan 的端到端行为。
//
// 关键判据（不只测"有占位符"，而是测无损）：
//   1. redact 产物无明文 PII，且有映射文件
//   2. restore 产物与原文逐字相等
//   3. scan 不落盘
//   4. 只读格式只检测不写回
//   5. 批量与目录递归
//   6. 退出码语义
//
// 用法: node tests/cli/integration.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO, 'packages', 'cli', 'src', 'index.mjs');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

/**
 * 跑 CLI，返回 {code, stdout, stderr}。不抛异常，便于断言退出码。
 */
function run(args, cwd = REPO) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-cli-'));

const SAMPLE = '姓名 张伟，身份证 110101199001011234，电话 13800138000\n';

try {
  // ── 1. 基本 redact → restore 往返 ──────────────────────────────────────
  console.log('\n[单文件往返]');
  const f1 = path.join(tmp, 'basic.txt');
  fs.writeFileSync(f1, SAMPLE, 'utf8');

  const r1 = run(['redact', f1]);
  check('redact 退出码 0', r1.code === 0, `code=${r1.code} stderr=${r1.stderr}`);
  const red1 = path.join(tmp, 'basic-redacted', 'basic.txt');
  check('redact 产物存在', fs.existsSync(red1));
  const redText = fs.readFileSync(red1, 'utf8');
  check('产物含占位符', redText.includes('⟦PII:'));
  check('产物无明文姓名', !redText.includes('张伟'));
  check('产物无明文证件号', !redText.includes('110101199001011234'));
  check('产物无明文手机号', !redText.includes('13800138000'));

  const mf1 = `${red1}.mapping.csv`;
  check('生成映射文件', fs.existsSync(mf1));
  const csv = fs.readFileSync(mf1, 'utf8');
  check('映射含 BOM（Excel 友好）', csv.charCodeAt(0) === 0xFEFF);
  check('映射含三列实体类型', /PERSON/.test(csv) && /ID_NUMBER/.test(csv) && /PHONE_NUMBER/.test(csv));

  const rs1 = run(['restore', red1]);
  check('restore 退出码 0', rs1.code === 0, `code=${rs1.code} stderr=${rs1.stderr}`);
  const restored1 = path.join(tmp, 'basic-restored', 'basic.txt');
  check('restore 产物存在', fs.existsSync(restored1));
  check('还原后逐字相等', fs.readFileSync(restored1, 'utf8') === SAMPLE,
    `got=${JSON.stringify(fs.readFileSync(restored1, 'utf8'))}`);

  // ── 2. scan 不落盘 ──────────────────────────────────────────────────────
  console.log('\n[scan 不落盘]');
  const f2 = path.join(tmp, 'scanme.txt');
  fs.writeFileSync(f2, SAMPLE, 'utf8');
  const r2 = run(['scan', f2]);
  check('scan 退出码 0', r2.code === 0);
  check('scan 不产生 redacted 目录', !fs.existsSync(path.join(tmp, 'scanme-redacted')));
  check('scan 不产生 restored 目录', !fs.existsSync(path.join(tmp, 'scanme-restored')));
  check('scan 报告命中数', /替换 3 处/.test(r2.stdout), `stdout=${r2.stdout}`);

  // ── 3. Office 格式往返 ──────────────────────────────────────────────────
  console.log('\n[docx 往返]');
  const { zipSync } = await import('fflate');
  const enc = new TextEncoder();
  const CT = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
  const RELS = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`;
  const DOC = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>姓名：张伟</w:t></w:r></w:p><w:p><w:r><w:t>电话 13800138000</w:t></w:r></w:p></w:body></w:document>`;
  const docx = path.join(tmp, 'report.docx');
  fs.writeFileSync(docx, zipSync({
    '[Content_Types].xml': enc.encode(CT),
    '_rels/.rels': enc.encode(RELS),
    'word/document.xml': enc.encode(DOC),
  }));

  const r3 = run(['redact', docx]);
  check('docx redact 退出码 0', r3.code === 0, `stderr=${r3.stderr}`);
  const redDocx = path.join(tmp, 'report-redacted', 'report.docx');
  check('docx 产物存在', fs.existsSync(redDocx));
  const { unzipSync } = await import('fflate');
  const outZip = unzipSync(new Uint8Array(fs.readFileSync(redDocx)));
  const outXml = new TextDecoder('utf-8').decode(outZip['word/document.xml']);
  check('docx 产物已脱敏', !outXml.includes('张伟') && outXml.includes('⟦PII:PERSON'));
  check('docx 保留结构', outXml.includes('<w:document') && outXml.includes('<w:p>'));

  const r4 = run(['restore', redDocx]);
  check('docx restore 退出码 0', r4.code === 0, `stderr=${r4.stderr}`);
  const restDocx = path.join(tmp, 'report-restored', 'report.docx');
  check('docx 还原产物存在', fs.existsSync(restDocx));
  const backZip = unzipSync(new Uint8Array(fs.readFileSync(restDocx)));
  const backXml = new TextDecoder('utf-8').decode(backZip['word/document.xml']);
  check('docx 还原含原文', backXml.includes('张伟') && backXml.includes('13800138000'));

  // ── 4. 只读格式不写回；.xls 现已可写 ─────────────────────────────────────
  console.log('\n[只读格式]');
  // 构造结构合法的 PDF（含正确 xref 偏移），验证只读路径不落盘。
  // 手工拼最小 PDF 必须算准 xref 偏移，否则 pdfjs 会报 Invalid PDF structure。
  const pdfText = 'Zhang Wei 110101199001011234';
  const objs = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length ${pdfText.length + 40}>>stream\nBT /F1 12 Tf 72 720 Td (${pdfText}) Tj ET\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  ];
  let pdf = '%PDF-1.4\n';
  const offs = [];
  for (const o of objs) { offs.push(pdf.length); pdf += `${o}\n`; }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offs) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;

  const ro = path.join(tmp, 'doc.pdf');
  fs.writeFileSync(ro, pdf, 'latin1');
  const r5 = run(['redact', ro]);
  check('.pdf redact 退出码 0', r5.code === 0, `code=${r5.code} stdout=${r5.stdout.replace(/\n/g, ' ')}`);
  check('.pdf 提示只读', /只读/.test(r5.stdout), `stdout=${r5.stdout.replace(/\n/g, ' ')}`);
  check('.pdf 不产生 redacted 目录', !fs.existsSync(path.join(tmp, 'doc-redacted')));

  console.log('\n[.xls 已可写]');
  // 造一份真实 .xls（OLE2 + SheetJS），验证 CLI 能落盘脱敏产物与映射
  const XLSX = (await import('xlsx')).default;
  const ws = XLSX.utils.aoa_to_sheet([['姓名', '电话'], ['张伟', '13800138000']]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'S1');
  const xls = path.join(tmp, 'real.xls');
  fs.writeFileSync(xls, XLSX.write(wb, { bookType: 'biff8', type: 'buffer' }));

  const rXls = run(['redact', xls]);
  check('.xls redact 退出码 0', rXls.code === 0, `code=${rXls.code} out=${rXls.stdout}`);
  const redXls = path.join(tmp, 'real-redacted', 'real.xls');
  check('.xls 产物存在', fs.existsSync(redXls));
  check('.xls 生成映射', fs.existsSync(`${redXls}.mapping.csv`));
  if (fs.existsSync(redXls)) {
    const back = XLSX.read(fs.readFileSync(redXls), { type: 'buffer' });
    const flat = XLSX.utils.sheet_to_json(back.Sheets[back.SheetNames[0]], { header: 1 }).flat().join('|');
    check('.xls 内容已脱敏', !flat.includes('张伟') && flat.includes('⟦PII:PERSON'), flat);
  }

  // ── 5. 目录递归批量 ─────────────────────────────────────────────────────
  console.log('\n[目录批量]');
  const batchDir = path.join(tmp, 'batch');
  fs.mkdirSync(batchDir, { recursive: true });
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(batchDir, `f${i}.txt`), `第${i}份 张伟 1380013800${i}\n`, 'utf8');
  }
  const r6 = run(['redact', batchDir, '-o', path.join(tmp, 'out')]);
  check('批量退出码 0', r6.code === 0, `stderr=${r6.stderr}`);
  const outDir = path.join(tmp, 'out');
  const produced = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((f) => f.endsWith('.txt')) : [];
  check('批量产出 5 个文件', produced.length === 5, `got=${produced.length}`);
  check('每个文件都有映射', produced.every((f) => fs.existsSync(path.join(outDir, `${f}.mapping.csv`))));

  // ── 5b. 三种输出模式 ───────────────────────────────────────────────────
  console.log('\n[输出模式]');
  const modeDir = path.join(tmp, 'modes');
  fs.mkdirSync(modeDir, { recursive: true });

  // 默认 sibling
  const m1 = path.join(modeDir, 'sib.txt');
  fs.writeFileSync(m1, '姓名 张伟 电话 13800138000\n', 'utf8');
  const rm1 = run(['redact', m1]);
  check('sibling 退出码 0', rm1.code === 0, rm1.stderr);
  check('sibling 产物在 <名>-redacted/',
    fs.existsSync(path.join(modeDir, 'sib-redacted', 'sib.txt')));
  check('sibling 原文件未变', fs.readFileSync(m1, 'utf8').includes('张伟'));

  // -o 指定目录
  const m2 = path.join(modeDir, 'out.txt');
  fs.writeFileSync(m2, '姓名 李四 电话 13900139000\n', 'utf8');
  const outTarget = path.join(tmp, 'chosen-out');
  const rm2 = run(['redact', m2, '-o', outTarget]);
  check('-o 退出码 0', rm2.code === 0, rm2.stderr);
  check('-o 产物落在指定目录', fs.existsSync(path.join(outTarget, 'out-redacted.txt')));
  check('-o 原文件未变', fs.readFileSync(m2, 'utf8').includes('李四'));

  // --overwrite 无 --force 应拒绝
  const m3 = path.join(modeDir, 'ovr.txt');
  fs.writeFileSync(m3, '姓名 王建国 电话 13700137000\n', 'utf8');
  const rm3 = run(['redact', m3, '--overwrite']);
  check('--overwrite 缺 --force 返回 2', rm3.code === 2, `code=${rm3.code}`);
  check('--overwrite 缺 --force 时原文件未变', fs.readFileSync(m3, 'utf8').includes('王建国'));
  check('拒绝提示列出将被覆盖的文件', /将被覆盖的文件/.test(rm3.stderr), rm3.stderr);

  // --overwrite --force 实际覆盖
  const rm4 = run(['redact', m3, '--overwrite', '--force']);
  check('--overwrite --force 退出码 0', rm4.code === 0, rm4.stderr);
  const ovr = fs.readFileSync(m3, 'utf8');
  check('原文件已被脱敏', !ovr.includes('王建国') && ovr.includes('⟦PII:'), ovr);
  check('不产生 -redacted 目录', !fs.existsSync(path.join(modeDir, 'ovr-redacted')));
  check('映射落在原文件旁', fs.existsSync(`${m3}.mapping.csv`));

  // 覆盖后能还原
  const rm5 = run(['restore', m3, '--overwrite', '--force']);
  check('覆盖模式还原退出码 0', rm5.code === 0, rm5.stderr);
  check('还原后回到原文',
    fs.readFileSync(m3, 'utf8').includes('王建国') && fs.readFileSync(m3, 'utf8').includes('13700137000'));

  // --overwrite 与 -o 互斥
  const rm6 = run(['redact', m3, '--overwrite', '-o', outTarget, '--force']);
  check('--overwrite 与 -o 互斥返回 2', rm6.code === 2, `code=${rm6.code}`);
  check('互斥提示明确', /互斥/.test(rm6.stderr), rm6.stderr);

  // ── 6. 退出码语义 ───────────────────────────────────────────────────────
  console.log('\n[退出码]');
  check('无参数返回 0（打印用法）', run([]).code === 0);
  check('未知命令返回 2', run(['bogus', f1]).code === 2);
  check('输入不存在返回 2', run(['redact', path.join(tmp, 'nope.txt')]).code === 2);
  check('空目录返回 3', (() => {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    return run(['redact', empty]).code === 3;
  })());
  // restore 缺映射应失败。
  // 必须放在独立的临时目录：否则祖先目录里前面步骤生成的 .pii-mappings
  // 会被自动向上查找命中，就测不到"确实找不到"这条路径。
  const orphanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-orphan-'));
  const orphan = path.join(orphanRoot, 'orphan.txt');
  fs.writeFileSync(orphan, '姓名 ⟦PII:PERSON:0001⟧\n', 'utf8');
  const rOrphan = run(['restore', orphan]);
  check('缺映射时 restore 返回 1', rOrphan.code === 1, `code=${rOrphan.code}`);
  check('错误提示指向 --mapping', /--mapping/.test(rOrphan.stderr), rOrphan.stderr);
  fs.rmSync(orphanRoot, { recursive: true, force: true });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nCLI_INTEGRATION ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_CLI_INTEGRATION_PASS');