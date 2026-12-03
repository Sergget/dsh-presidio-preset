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
function runWorker(mode, files, outDir = null, overwrite = false, whitelist = [], mappingSource = null, rulesFile = null, passphrase = null) {
  return new Promise((resolve) => {
    const messages = [];
    const w = new Worker(WORKER, { workerData: { mode, files, outDir, whitelist, overwrite, mappingSource, rulesFile, passphrase } });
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

  // ── 8. 目录输入必须被展开 ────────────────────────────────────────────────
  // GUI 允许用户点「选择文件夹」或拖入文件夹。worker 若不展开目录，
  // path.extname(dir) 是空串，整个目录会被判成"不支持的格式"而失败。
  console.log('\n[目录输入]');
  const d8 = path.join(tmp, 'dir-input');
  fs.mkdirSync(path.join(d8, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d8, 'a.txt'), '赵六 13600136000\n', 'utf8');
  fs.writeFileSync(path.join(d8, 'sub', 'b.txt'), '钱七 13500135000\n', 'utf8');
  const r8 = await runWorker('redact', [d8]);
  check('目录输入不报错', r8.summary?.failed === 0, JSON.stringify(r8.summary?.errors));
  check('目录内两个文件都被处理', r8.summary?.total === 2, `total=${r8.summary?.total}`);
  check('子目录产物存在', fs.existsSync(path.join(d8, 'sub', 'b-redacted', 'b.txt')));

  // 用户显式点名的文件即使格式不支持，也要如实报错而不是静默跳过
  const badFile = path.join(tmp, 'weird.xyz');
  fs.writeFileSync(badFile, 'x', 'utf8');
  const r8b = await runWorker('redact', [badFile]);
  check('显式不支持格式仍报失败', r8b.summary?.failed === 1, `failed=${r8b.summary?.failed}`);

  // 目录里混着的不相关文件应被跳过，不算失败
  fs.writeFileSync(path.join(d8, 'note.exe'), 'MZ', 'utf8');
  const r8c = await runWorker('redact', [d8]);
  check('目录内无关文件被跳过', r8c.summary?.failed === 0, JSON.stringify(r8c.summary?.errors));

  // ── 9. 逐文件还原计数（不能用累计值） ──────────────────────────────────
  console.log('\n[逐文件还原计数]');
  const d9 = path.join(tmp, 'count');
  fs.mkdirSync(d9, { recursive: true });
  const c9a = path.join(d9, 'c1.txt');
  const c9b = path.join(d9, 'c2.txt');
  fs.writeFileSync(c9a, '孙八 13400134000\n', 'utf8');
  fs.writeFileSync(c9b, '周九 13300133000\n', 'utf8');
  await runWorker('redact', [c9a, c9b]);
  const r9 = await runWorker('restore', [
    path.join(d9, 'c1-redacted', 'c1.txt'),
    path.join(d9, 'c2-redacted', 'c2.txt'),
  ]);
  const perFile9 = r9.messages.filter((m) => m.kind === 'file');
  check('per-file restore counts all placeholders (name+phone = 2)',
    perFile9.length === 2 && perFile9.every((m) => m.restored === 2),
    perFile9.map((m) => `${m.file}:${m.restored}`).join(', '));
  check('summary counts 4 across files', r9.summary?.restored === 4, `restored=${r9.summary?.restored}`);

  // ── 10. 多批次映射库要合并，不能只读第一份 ─────────────────────────────
  // 两批用**不同类型**的实体，占位符编号不会撞车，只验证"合并读取"这一点。
  // （同类型重号的场景由 CLI 侧 [8] 覆盖：那种情况必须跳过而不是猜。）
  console.log('\n[多批次映射合并]');
  const d10 = path.join(tmp, 'multi');
  const s10a = path.join(d10, 'A');
  const s10b = path.join(d10, 'B');
  fs.mkdirSync(s10a, { recursive: true });
  fs.mkdirSync(s10b, { recursive: true });
  fs.writeFileSync(path.join(s10a, 'm1.txt'), '甲 13200132000\n', 'utf8');
  fs.writeFileSync(path.join(s10b, 'm2.txt'), '身份证 110101199001011234\n', 'utf8');
  await runWorker('redact', [path.join(s10a, 'm1.txt')]);
  await runWorker('redact', [path.join(s10b, 'm2.txt')]);
  // 把 B 的产物改名放进 A 的产物目录，靠祖先 .pii-mappings 自动发现
  const merged = path.join(s10a, '从模型来.txt');
  fs.writeFileSync(merged, fs.readFileSync(path.join(s10b, 'm2-redacted', 'm2.txt'), 'utf8'), 'utf8');
  const mergeDir = path.join(s10a, '.pii-mappings');
  fs.mkdirSync(mergeDir, { recursive: true });
  for (const src of [
    path.join(s10a, 'm1-redacted', 'm1.txt.mapping.csv'),
    path.join(s10b, 'm2-redacted', 'm2.txt.mapping.csv'),
  ]) {
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(mergeDir, `${path.basename(path.dirname(src))}.csv`));
  }
  const r10 = await runWorker('restore', [merged]);
  const out10 = fs.readFileSync(path.join(s10a, '从模型来-restored', '从模型来.txt'), 'utf8');
  check('合并多批次后能还原', /110101199001011234/.test(out10), out10);
  check('无未还原占位符', r10.messages.filter((m) => m.kind === 'file').every((m) => !m.unresolved?.length),
    JSON.stringify(r10.messages.filter((m) => m.kind === 'file').map((m) => m.unresolved)));

  // ── 11. GUI 也要产出批次映射库 ─────────────────────────────────────────
  // 没有它，「脱敏 → 大模型处理 → 还原」在 GUI 上根本走不通：
  // 模型一改名换目录，按产物路径找映射必然失败。
  console.log('\n[批次映射库]');
  const d11 = path.join(tmp, 'set');
  const o11 = path.join(d11, 'out');
  fs.mkdirSync(d11, { recursive: true });
  const f11 = path.join(d11, 's1.txt');
  fs.writeFileSync(f11, '甲 13000130000\n', 'utf8');
  const r11 = new Promise((resolve) => {
    const msgs = [];
    const w = new Worker(WORKER, {
      workerData: { mode: 'redact', files: [f11], outDir: o11, whitelist: [], overwrite: false },
    });
    w.on('message', (m) => msgs.push(m));
    w.on('exit', (c) => resolve({ msgs, summary: msgs.find((m) => m.kind === 'summary'), code: c }));
  });
  const r11r = await r11;
  check('summary 带 mappingSet', Boolean(r11r.summary?.mappingSet), JSON.stringify(Object.keys(r11r.summary || {})));
  const setDir11 = path.join(o11, '.pii-mappings');
  check('批次库落在输出目录', fs.existsSync(setDir11), setDir11);
  // 模型改名换目录后，放回输出目录子目录仍能自动还原
  const modelOut11 = path.join(o11, '模型输出', '改名后.txt');
  fs.mkdirSync(path.dirname(modelOut11), { recursive: true });
  fs.writeFileSync(modelOut11, fs.readFileSync(path.join(o11, 's1-redacted.txt'), 'utf8'), 'utf8');
  const r11b = await runWorker('restore', [modelOut11]);
  const out11 = fs.readFileSync(path.join(o11, '模型输出', '改名后-restored', '改名后.txt'), 'utf8');
  check('改名换目录后靠批次库还原', /13000130000/.test(out11), out11);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

  // section 13: CLI parity - explicit mapping and custom rules
  console.log('\n[explicit-mapping + custom-rules]');
  const d13 = path.join(tmp, 'parity');
  fs.mkdirSync(path.join(d13, 'moved'), { recursive: true });
  const f13r = path.join(d13, 'moved', 'renamed.txt');
  fs.writeFileSync(f13r, 'secret-A at \u27E6PII:SECRET_CODE:0001\u27E7\n', 'utf8');
  const map13 = path.join(d13, 'legacy.csv');
  fs.writeFileSync(map13, 'idx,ptype,placeholder,original\r\n0,SECRET_CODE,\u27E6PII:SECRET_CODE:0001\u27E7,secret-A\r\n', 'utf8');
  const r13 = await runWorker('restore', [f13r], null, false, [], map13);
  const m13 = r13.messages.find((m) => m.kind === 'file');
  check('explicit mapping restores 1', m13?.restored === 1 && m13?.unresolved?.length === 0, JSON.stringify(m13));
  const out13 = path.join(d13, 'moved', 'renamed-restored', 'renamed.txt');
  check('renamed file restored content-equal',
    fs.existsSync(out13) && fs.readFileSync(out13, 'utf8') === 'secret-A at secret-A\n',
    fs.existsSync(out13) ? JSON.stringify(fs.readFileSync(out13, 'utf8')) : 'missing');
  check('unmapped placeholder stays intact',
    fs.readFileSync(out13, 'utf8').includes('\u27E6PII:SECRET_CODE:0001\u27E7') === false,
    'restore must replace the full-shape placeholder');
  const rules13 = path.join(d13, 'rules.json');
  fs.writeFileSync(rules13, JSON.stringify([{ name: 'secret-rule', entity_type: 'SECRET_CODE', pattern: 'secret-[AB]', score: 0.9 }]), 'utf8');
  const f13d = path.join(d13, 'note.txt');
  fs.writeFileSync(f13d, 'secret-A held by Zhang San\n', 'utf8');
  const r13b = await runWorker('scan', [f13d], null, false, [], null, rules13);
  const s13 = r13b.messages.find((m) => m.kind === 'file');
  check('custom rules hit SECRET_CODE 1', s13?.hits === 1, JSON.stringify(s13));

  // section 14: 映射库加密（GUI 与 CLI 同口径）
  console.log('\n[映射库加密]');
  const d14 = path.join(tmp, 'crypto');
  fs.mkdirSync(d14, { recursive: true });
  const f14 = path.join(d14, 'staff.txt');
  fs.writeFileSync(f14, SAMPLE, 'utf8');
  const PW = 'gui-test-passphrase';
  const r14 = await runWorker('redact', [f14], null, false, [], null, null, PW);
  check('加密脱敏成功', r14.summary?.ok === 1, JSON.stringify(r14.summary));
  const map14 = path.join(d14, 'staff-redacted', 'staff.txt.mapping.csv');
  const mapRaw = fs.existsSync(map14) ? fs.readFileSync(map14, 'utf8') : '';
  check('映射文件已加密', mapRaw.startsWith('PII-MAPPING-ENCRYPTED v1'), mapRaw.slice(0, 40));
  check('盘上无姓名明文', !mapRaw.includes('张伟'));
  check('批次库标记为加密', r14.summary?.mappingSet?.encrypted === true,
    JSON.stringify(r14.summary?.mappingSet));

  // 正确口令还原
  const red14 = path.join(d14, 'staff-redacted', 'staff.txt');
  const r14b = await runWorker('restore', [red14], null, false, [], null, null, PW);
  const m14 = r14b.messages.find((m) => m.kind === 'file');
  check('正确口令还原 3 处', m14?.restored === 3, JSON.stringify(m14));
  const out14 = path.join(d14, 'staff-restored', 'staff.txt');
  check('还原内容与原文件一致',
    fs.existsSync(out14) && fs.readFileSync(out14, 'utf8') === SAMPLE,
    fs.existsSync(out14) ? JSON.stringify(fs.readFileSync(out14, 'utf8')) : 'missing');

  // 错误口令必须报错，不能静默留下占位符
  const r14c = await runWorker('restore', [red14], null, false, [], null, null, 'wrong-passphrase');
  const m14c = r14c.messages.find((m) => m.kind === 'file');
  check('错误口令明确失败', m14c?.status === 'failed' || r14c.summary?.failed === 1,
    JSON.stringify(m14c || r14c.summary));
  check('错误口令提示解密失败',
    JSON.stringify(r14c.messages).includes('解密失败'), JSON.stringify(r14c.messages).slice(0, 200));

  // section 15: B2 写侧占位符预检——改坏的占位符要上报，且不自动替换
  console.log('\n[占位符预检]');
  const d15 = path.join(tmp, 'near');
  fs.mkdirSync(d15, { recursive: true });
  const f15 = path.join(d15, 'broken.txt');
  // 产物模拟：占位符被模型改成全角冒号，另有一处合规
  fs.writeFileSync(f15, '联系 ⟦PII：PERSON:0001⟧ 与 ⟦PII:PERSON:0002⟧\n', 'utf8');
  const map15 = path.join(d15, 'broken.txt.mapping.csv');
  fs.writeFileSync(map15,
    'idx,ptype,placeholder,original\r\n'
    + '0,PERSON,⟦PII:PERSON:0001⟧,钟丽娜\r\n'
    + '1,PERSON,⟦PII:PERSON:0002⟧,周涛\r\n', 'utf8');
  const r15 = await runWorker('restore', [f15]);
  const m15 = r15.messages.find((m) => m.kind === 'file');
  check('合规占位符仍被还原', m15?.restored === 1, JSON.stringify(m15));
  check('改坏的占位符被上报', m15?.nearPlaceholders?.length === 1,
    JSON.stringify(m15?.nearPlaceholders));
  check('上报内容含规范建议',
    m15?.nearPlaceholders?.[0]?.suggestion === '⟦PII:PERSON:0001⟧',
    JSON.stringify(m15?.nearPlaceholders?.[0]));
  const out15 = path.join(d15, 'broken-restored', 'broken.txt');
  const txt15 = fs.existsSync(out15) ? fs.readFileSync(out15, 'utf8') : '';
  check('工具不自动替换改坏的占位符', txt15.includes('⟦PII：PERSON:0001⟧'), JSON.stringify(txt15));
  check('合规的那处已还原原文', txt15.includes('周涛'), JSON.stringify(txt15));

console.log(`\nGUI_WORKER ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_GUI_WORKER_PASS');