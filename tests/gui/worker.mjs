// GUI worker 测试：不依赖 Electron 运行时，直接驱动 worker_threads。
//
// 为什么这样测：本环境 Electron 二进制下载失败（网络受限），无法启动窗口，
// 但 GUI 的全部业务逻辑都在 worker.mjs 里（识别、脱敏、写映射、还原、掩码预览）。
// 把这块测透，等 Electron 可安装时界面只是壳。
//
// 用法: node tests/gui/worker.mjs

import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WORKER = path.join(REPO, 'packages', 'gui', 'src', 'main', 'worker.cjs');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

/**
 * 跑一次 worker 任务，收集全部消息。
 * @returns {Promise<{messages: object[], summary: object|null, code: number}>}
 */
function runWorker(mode, files, outDir = null, overwrite = false) {
  return new Promise((resolve) => {
    const messages = [];
    const w = new Worker(WORKER, { workerData: { mode, files, outDir, whitelist: [], overwrite } });
    w.on('message', (m) => messages.push(m));
    w.on('error', (e) => messages.push({ kind: 'error', message: e.message }));
    w.on('exit', (code) => {
      resolve({ messages, summary: messages.find((m) => m.kind === 'summary') || null, code });
    });
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-gui-'));
const SAMPLE = '姓名 张伟，身份证 110101199001011234，电话 13800138000\n';

try {
  // ── 1. 单文件脱敏 ────────────────────────────────────────────────────────
  console.log('\n[单文件脱敏]');
  const f1 = path.join(tmp, 'one.txt');
  fs.writeFileSync(f1, SAMPLE, 'utf8');
  const r1 = await runWorker('redact', [f1]);
  check('worker 正常退出', r1.code === 0, `code=${r1.code}`);
  check('收到 summary', r1.summary !== null);
  check('识别 3 处', r1.summary?.replaced === 3, `replaced=${r1.summary?.replaced}`);
  check('实体分布正确',
    r1.summary?.entities?.PERSON === 1 && r1.summary?.entities?.ID_NUMBER === 1 && r1.summary?.entities?.PHONE_NUMBER === 1,
    JSON.stringify(r1.summary?.entities));

  const red = path.join(tmp, 'one-redacted', 'one.txt');
  check('产物存在', fs.existsSync(red));
  const redText = fs.readFileSync(red, 'utf8');
  check('产物无明文', !redText.includes('张伟') && !redText.includes('13800138000'));
  check('映射已生成', fs.existsSync(`${red}.mapping.csv`));

  // ── 2. 预览必须掩码，不能泄露完整 PII ────────────────────────────────────
  console.log('\n[预览掩码]');
  const preview = r1.summary?.preview ?? [];
  check('有预览条目', preview.length > 0, `len=${preview.length}`);
  const previewText = JSON.stringify(preview);
  check('预览不含完整姓名', !previewText.includes('张伟'), previewText);
  check('预览不含完整证件号', !previewText.includes('110101199001011234'), previewText);
  check('预览不含完整手机号', !previewText.includes('13800138000'), previewText);
  check('预览含掩码星号', previewText.includes('*'), previewText);

  // ── 3. 还原往返 ──────────────────────────────────────────────────────────
  console.log('\n[还原往返]');
  const r2 = await runWorker('restore', [red]);
  check('还原退出码 0', r2.code === 0);
  check('还原 3 处', r2.summary?.restored === 3, `restored=${r2.summary?.restored}`);
  const restored = path.join(tmp, 'one-restored', 'one.txt');
  check('还原产物存在', fs.existsSync(restored));
  check('还原后逐字相等', fs.readFileSync(restored, 'utf8') === SAMPLE,
    `got=${JSON.stringify(fs.readFileSync(restored, 'utf8'))}`);

  // ── 4. 只读格式：只检测，不写回（.xls 现已可写，见第 4b 节） ─────────────
  console.log('\n[只读格式]');
  // 用结构合法的 PDF 验证只读路径
  const pdfText = 'Zhang Wei 110101199001011234';
  const objs = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length ${pdfText.length + 40}>>stream\nBT /F1 12 Tf 72 720 Td (${pdfText}) Tj ET\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  ];
  let pdfBytes = '%PDF-1.4\n';
  const offs = [];
  for (const o of objs) { offs.push(pdfBytes.length); pdfBytes += `${o}\n`; }
  const xrefStart = pdfBytes.length;
  pdfBytes += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offs) pdfBytes += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdfBytes += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;

  const pdfPath = path.join(tmp, 'readonly.pdf');
  fs.writeFileSync(pdfPath, pdfBytes, 'latin1');
  const r3 = await runWorker('redact', [pdfPath]);
  const roMsg = r3.messages.find((m) => m.kind === 'file');
  check('只读状态标记为 readonly', roMsg?.status === 'readonly', JSON.stringify(roMsg));
  check('只读带说明', typeof roMsg?.note === 'string' && roMsg.note.length > 0);
  check('只读不产生产物', !fs.existsSync(path.join(tmp, 'readonly-redacted')));

  // ── 4b. .xls 现在可写 ────────────────────────────────────────────────────
  console.log('\n[.xls 可写]');
  const XLSX = (await import('xlsx')).default;
  const wsX = XLSX.utils.aoa_to_sheet([['姓名', '电话'], ['张伟', '13800138000']]);
  const wbX = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wbX, wsX, 'S1');
  const xlsPath = path.join(tmp, 'payroll.xls');
  fs.writeFileSync(xlsPath, XLSX.write(wbX, { bookType: 'biff8', type: 'buffer' }));

  const r3b = await runWorker('redact', [xlsPath]);
  const xlsMsg = r3b.messages.find((m) => m.kind === 'file');
  check('.xls 状态为 redacted（不再只读）', xlsMsg?.status === 'redacted', JSON.stringify(xlsMsg));
  const redXls = path.join(tmp, 'payroll-redacted', 'payroll.xls');
  check('.xls 产物存在', fs.existsSync(redXls));
  if (fs.existsSync(redXls)) {
    const back = XLSX.read(fs.readFileSync(redXls), { type: 'buffer' });
    const flat = XLSX.utils.sheet_to_json(back.Sheets[back.SheetNames[0]], { header: 1 }).flat().join('|');
    check('.xls 内容已脱敏', !flat.includes('张伟') && flat.includes('⟦PII:PERSON'), flat);
  }

  // ── 5. 批量与失败隔离 ────────────────────────────────────────────────────
  console.log('\n[批量与错误隔离]');
  const batch = [
    path.join(tmp, 'b1.txt'),
    path.join(tmp, 'b2.txt'),
    path.join(tmp, 'missing.txt'), // 不存在，应记为失败但不中断整批
    path.join(tmp, 'b3.txt'),
  ];
  fs.writeFileSync(batch[0], '张伟 13800138001\n', 'utf8');
  fs.writeFileSync(batch[1], '李四 13800138002\n', 'utf8');
  fs.writeFileSync(batch[3], '王五 13800138003\n', 'utf8');

  const outDir = path.join(tmp, 'bulkout');
  const r4 = await runWorker('redact', batch, outDir);
  check('批量成功 3 个', r4.summary?.ok === 3, `ok=${r4.summary?.ok}`);
  check('批量失败 1 个', r4.summary?.failed === 1, `failed=${r4.summary?.failed}`);
  check('失败项有错误信息', (r4.summary?.errors ?? []).some((e) => /missing/.test(e.file)),
    JSON.stringify(r4.summary?.errors));
  check('批量产出 3 个文件',
    fs.existsSync(outDir) && fs.readdirSync(outDir).filter((f) => f.endsWith('.txt')).length === 3,
    `outDir 存在=${fs.existsSync(outDir)}`);

  // ── 6. 不支持格式应报错而非静默跳过 ──────────────────────────────────────
  console.log('\n[不支持格式]');
  const bin = path.join(tmp, 'data.bin');
  fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3]));
  const r5 = await runWorker('redact', [bin]);
  check('不支持格式记为失败', r5.summary?.failed === 1, `failed=${r5.summary?.failed}`);
  check('错误信息含格式', /不支持/.test(JSON.stringify(r5.summary?.errors)),
    JSON.stringify(r5.summary?.errors));

  // ── 7. 三种输出模式 ──────────────────────────────────────────────────────
  console.log('\n[输出模式]');

  // 7a. 默认 sibling：源文件旁 <名>-redacted/
  const s1 = path.join(tmp, 'sib', 'x.txt');
  fs.mkdirSync(path.dirname(s1), { recursive: true });
  fs.writeFileSync(s1, '姓名 张伟 电话 13800138000\n', 'utf8');
  await runWorker('redact', [s1]);
  check('sibling: 产物在 <名>-redacted/ 下',
    fs.existsSync(path.join(tmp, 'sib', 'x-redacted', 'x.txt')));
  check('sibling: 原文件未变',
    fs.readFileSync(s1, 'utf8').includes('张伟'));

  // 7b. outDir：写入指定目录，文件名加后缀
  const s2 = path.join(tmp, 'outmode', 'y.txt');
  fs.mkdirSync(path.dirname(s2), { recursive: true });
  fs.writeFileSync(s2, '姓名 李四 电话 13900139000\n', 'utf8');
  const outTarget = path.join(tmp, 'outputs');
  await runWorker('redact', [s2], outTarget);
  check('outDir: 产物落在指定目录',
    fs.existsSync(path.join(outTarget, 'y-redacted.txt')));
  check('outDir: 原文件未变',
    fs.readFileSync(s2, 'utf8').includes('李四'));

  // 7c. overwrite：原地替换，不产生副本
  const s3 = path.join(tmp, 'ovr', 'z.txt');
  fs.mkdirSync(path.dirname(s3), { recursive: true });
  fs.writeFileSync(s3, '姓名 王建国 电话 13700137000\n', 'utf8');
  const r6 = await runWorker('redact', [s3], null, true);
  check('overwrite: 执行成功', r6.summary?.ok === 1, JSON.stringify(r6.summary?.errors));
  const after = fs.readFileSync(s3, 'utf8');
  check('overwrite: 原文件已被脱敏', !after.includes('王五') && after.includes('⟦PII:'), after);
  check('overwrite: 不产生 -redacted 目录', !fs.existsSync(path.join(tmp, 'ovr', 'z-redacted')));
  check('overwrite: 映射落在原文件旁',
    fs.existsSync(`${s3}.mapping.csv`));

  // 7d. overwrite 后能还原
  const r7 = await runWorker('restore', [s3], null, true);
  check('overwrite: 还原成功', r7.summary?.ok === 1, JSON.stringify(r7.summary?.errors));
  const back = fs.readFileSync(s3, 'utf8');
  check('overwrite: 还原后逐字回到原文', back.includes('王建国') && back.includes('13700137000'), back);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nGUI_WORKER ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_GUI_WORKER_PASS');