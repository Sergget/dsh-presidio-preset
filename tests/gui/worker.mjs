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
const WORKER = path.join(REPO, 'packages', 'gui', 'src', 'main', 'worker.mjs');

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
function runWorker(mode, files, outDir = null) {
  return new Promise((resolve) => {
    const messages = [];
    const w = new Worker(WORKER, { workerData: { mode, files, outDir, whitelist: [] } });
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

  // ── 4. 只读格式：只检测，不写回 ──────────────────────────────────────────
  console.log('\n[只读格式]');
  const xls = path.join(tmp, 'old.xls');
  const header = Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
  fs.writeFileSync(xls, Buffer.concat([header, Buffer.from('110101199001011234', 'utf16le')]));
  const r3 = await runWorker('redact', [xls]);
  const xlsMsg = r3.messages.find((m) => m.kind === 'file');
  check('只读状态标记为 readonly', xlsMsg?.status === 'readonly', JSON.stringify(xlsMsg));
  check('只读带说明', typeof xlsMsg?.note === 'string' && xlsMsg.note.length > 0);
  check('只读不产生产物', !fs.existsSync(path.join(tmp, 'old-redacted')));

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
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nGUI_WORKER ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_GUI_WORKER_PASS');