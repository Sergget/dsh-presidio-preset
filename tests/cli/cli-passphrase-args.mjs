// CLI 口令与 --encrypt 的参数校验回归。
//
// 为什么单独测这一套：这些都是「静默降级」类问题——
// 命令照常成功、退出码 0、看起来一切正常，但用户以为自己启用了加密保护，
// 实际根本没有。这类缺陷在单元测试里很难自然覆盖，只能针对参数组合逐条固定。
//
// 行为契约：
//   1. 用户显式给了 --passphrase-file，无论本次是否需要口令，文件不存在must报错
//      （否则 `redact --passphrase-file 写错路径` 会静默写成明文）
//   2. --encrypt 只能与 redact 同用，scan/restore 上用了必须报错而不是忽略
//   3. 需要口令却拿不到时必须失败，不能降级成不加密
//   4. 上述所有报错都以用法错误退出码（2）结束
//
// 用法: node tests/cli/cli-passphrase-args.mjs

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO, 'packages', 'cli', 'src', 'index.mjs');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

/**
 * 跑一次 CLI。显式清掉 PII_MAPPING_PASSPHRASE，避免宿主机环境变量干扰用例。
 * @returns {{code: number, out: string, err: string}}
 */
function run(args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, PII_MAPPING_PASSPHRASE: '', ...env },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-cli-args-'));
const SRC = path.join(T, 'a.txt');
fs.writeFileSync(SRC, '张三 13800138000\n', 'utf8');

try {
  // [1] 口令文件不存在：即使命令本身不需要口令，也必须报错（不能静默写明文）
  const missing = path.join(T, 'no-such-passphrase.txt');
  const r1 = run(['redact', SRC, '--passphrase-file', missing]);
  check('redact + 不存在的口令文件报错', r1.code === 2, `code=${r1.code}`);
  check('报错含「口令文件不存在」', r1.err.includes('口令文件不存在'), r1.err.trim());
  // 关键：不能产出任何映射（说明确实没继续往下跑）
  check('报错时未产生映射文件',
    !fs.existsSync(path.join(T, 'a-redacted', 'a.txt.mapping.csv')));

  // [2] scan 同样要校验（scan 不写映射，但用户给了无效路径仍要告知）
  const r2 = run(['scan', SRC, '--passphrase-file', missing]);
  check('scan + 不存在的口令文件报错', r2.code === 2, `code=${r2.code}`);

  // [3] 口令文件有效但本次不需要：提示「不会被使用」，但命令照常成功
  const pwFile = path.join(T, 'pw.txt');
  fs.writeFileSync(pwFile, 'some-passphrase\n', 'utf8');
  const r3 = run(['redact', SRC, '--passphrase-file', pwFile]);
  check('口令文件有效但不加密时命令成功', r3.code === 0, `code=${r3.code}`);
  check('提示口令未被使用', r3.err.includes('口令不会被使用'), r3.err.trim());
  // 明文映射带 BOM（serializeMapping 有意加，方便 Excel 直接打开），
  // 所以不能断言「以 idx, 开头」，改为断言它不是加密容器。
  const plainMap = fs.readFileSync(path.join(T, 'a-redacted', 'a.txt.mapping.csv'), 'utf8');
  check('确实写的是明文映射',
    !plainMap.startsWith('PII-MAPPING-ENCRYPTED') && plainMap.includes('placeholder'), plainMap.slice(0, 40));

  // [4] --encrypt 用于 scan / restore：报错而不是静默忽略
  const r4 = run(['scan', SRC, '--encrypt'], { PII_MAPPING_PASSPHRASE: 'x' });
  check('scan + --encrypt 报错', r4.code === 2, `code=${r4.code}`);
  check('scan 报错说明原因', r4.err.includes('只能与 redact 同用'), r4.err.trim());

  const redacted = path.join(T, 'a-redacted', 'a.txt');
  const r5 = run(['restore', redacted, '--encrypt'], { PII_MAPPING_PASSPHRASE: 'x' });
  check('restore + --encrypt 报错', r5.code === 2, `code=${r5.code}`);
  check('restore 报错说明原因', r5.err.includes('只能与 redact 同用'), r5.err.trim());

  // [5] redact + --encrypt 但没有任何口令来源：必须失败（不能降级成明文）
  fs.rmSync(path.join(T, 'a-redacted'), { recursive: true, force: true });
  const r6 = run(['redact', SRC, '--encrypt']);
  check('--encrypt 无口令来源时报错', r6.code === 2, `code=${r6.code}`);
  check('报错指明两种口令来源',
    r6.err.includes('PII_MAPPING_PASSPHRASE') && r6.err.includes('--passphrase-file'), r6.err.trim());
  check('未降级成明文映射',
    !fs.existsSync(path.join(T, 'a-redacted', 'a.txt.mapping.csv')));

  // [6] 正常路径：redact + --encrypt + 口令 → 加密成功，盘上无原文
  const r7 = run(['redact', SRC, '--encrypt'], { PII_MAPPING_PASSPHRASE: 'correct-pass' });
  check('redact + --encrypt + 口令成功', r7.code === 0, `code=${r7.code}`);
  const mapPath = path.join(T, 'a-redacted', 'a.txt.mapping.csv');
  const mapRaw = fs.existsSync(mapPath) ? fs.readFileSync(mapPath, 'utf8') : '';
  check('映射确实被加密', mapRaw.startsWith('PII-MAPPING-ENCRYPTED v1'), mapRaw.slice(0, 40));
  check('盘上无姓名明文', !mapRaw.includes('张三'));

  // [7] 还原时用错误口令必须失败（不能静默留下占位符）
  const r8 = run(['restore', redacted], { PII_MAPPING_PASSPHRASE: 'wrong-pass' });
  check('错误口令还原失败', r8.code === 1, `code=${r8.code}`);
  check('失败原因写明解密失败',
    (r8.err + r8.out).includes('解密失败'), (r8.err + r8.out).slice(0, 200));

  // [8] 正确口令还原成功且内容还原
  const r9 = run(['restore', redacted], { PII_MAPPING_PASSPHRASE: 'correct-pass' });
  check('正确口令还原成功', r9.code === 0, `code=${r9.code}`);
  const restored = path.join(T, 'a-restored', 'a.txt');
  check('还原内容与原文一致',
    fs.existsSync(restored) && fs.readFileSync(restored, 'utf8') === '张三 13800138000\n',
    fs.existsSync(restored) ? JSON.stringify(fs.readFileSync(restored, 'utf8')) : 'missing');
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

console.log(`\nCLI_PASSPHRASE_ARGS ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_CLI_PASSPHRASE_ARGS_PASS');
