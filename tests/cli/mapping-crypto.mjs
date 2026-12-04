// 映射库加密回归（PLAN-productization §7.1-B1）。
//
// 行为契约：
//   1. 加密后的映射文件里**不得**出现任何原文（这是这条需求存在的理由）
//   2. 同一口令能原样解回；口令错 / 无口令必须报错，**不能**静默返回空映射
//   3. 加密映射与明文映射的定位规则完全一致（按首行标识自动识别，不改文件名）
//   4. 索引文件同样加密——文件名本身可能就是 PII
//   5. 不加密时行为与改动前完全一致（默认路径零变化）
//
// 用法: node tests/cli/mapping-crypto.mjs

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const M = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'mapping.mjs')).href);
const C = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'mapping-crypto.mjs')).href);

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}
/** 断言抛错，且错误信息包含关键词 */
function throws(name, fn, kw) {
  try { fn(); check(name, false, '未抛错'); } catch (e) {
    check(name, !kw || e.message.includes(kw), e.message);
  }
}

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-crypto-'));
const PW = 'correct horse battery staple';
const rows = [
  { placeholder: '⟦PII:PERSON:0001⟧', original: '钟丽娜' },
  { placeholder: '⟦PII:PHONE_NUMBER:0001⟧', original: '13800138000' },
];

try {
  // [1] 单文件映射加密：盘上不得有原文
  const out = path.join(T, 'a.txt');
  const mp = M.writeMappingCsv(out, rows, { passphrase: PW });
  const raw = fs.readFileSync(mp, 'utf8');
  check('加密文件有标识', C.isEncryptedText(raw), raw.slice(0, 40));
  check('盘上无姓名明文', !raw.includes('钟丽娜'));
  check('盘上无号码明文', !raw.includes('13800138000'));
  check('明文映射不出现表头', !raw.includes('placeholder,original'));

  // [2] 解回一致
  const back = M.readMappingCsv(mp, PW);
  check('解回条目数一致', back.size === 2, String(back.size));
  check('解回原文一致', back.get('⟦PII:PERSON:0001⟧') === '钟丽娜');

  // [3] 口令错 / 缺口令必须报错
  throws('口令错误抛错', () => M.readMappingCsv(mp, 'wrong'), '口令错误');
  throws('缺口令抛错', () => M.readMappingCsv(mp, null), '需要口令');

  // [4] 篡改密文必须被 GCM 校验拦住（否则会拿坏映射静默还原）
  const tampered = raw.replace(/[A-Za-z0-9+/]{10}/, (s) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1));
  fs.writeFileSync(`${out}.mapping.csv`, tampered);
  throws('篡改后解密失败', () => M.readMappingCsv(`${out}.mapping.csv`, PW), '解密失败');

  // [5] 不传口令时行为与旧版一致（默认路径不变）
  const plainPath = M.writeMappingCsv(path.join(T, 'b.txt'), rows);
  const plainRaw = fs.readFileSync(plainPath, 'utf8');
  check('默认仍写明文', !C.isEncryptedText(plainRaw) && plainRaw.includes('钟丽娜'));
  check('默认明文可读回', M.readMappingCsv(plainPath).size === 2);

  // [6] 批次库：CSV 与索引都加密
  const set = M.writeMappingSet(T, 'batch-1', [
    { file: path.join(T, '张三-2026工资.xlsx'), source: 'x.xlsx', ...rows[0] },
  ], { passphrase: PW });
  check('批次标记为已加密', set.encrypted === true);
  const setCsv = fs.readFileSync(set.file, 'utf8');
  const setIdx = fs.readFileSync(set.indexPath, 'utf8');
  check('批次 CSV 无原文', !setCsv.includes('钟丽娜') && C.isEncryptedText(setCsv));
  // 索引里的文件名本身就是 PII，必须一并加密
  check('索引无文件名明文', !setIdx.includes('张三-2026工资') && C.isEncryptedText(setIdx));
  const idxJson = JSON.parse(C.decryptText(setIdx, PW));
  check('索引解回文件名正确', idxJson.files[0].source === 'x.xlsx');

  // [7] 定位不受加密影响：祖先 .pii-mappings 里的加密映射能被自动找到
  const deep = path.join(T, 'deep');
  fs.mkdirSync(deep, { recursive: true });
  const fb = path.join(deep, 'payload.txt');
  fs.writeFileSync(fb, '⟦PII:PERSON:0001⟧');
  const found = M.resolveMapping(fb, null, PW);
  check('祖先加密映射可定位', found.via === 'ancestor-set' && found.map.size > 0, found.via);
  check('定位到的条目可还原', M.restoreWithMap('⟦PII:PERSON:0001⟧', found.map).text === '钟丽娜');

  // [8] 加密映射但没给口令：报错要说"需要口令"，不能说"没找到映射"
  throws('无口令定位报需口令', () => M.resolveMapping(fb, null, null), '无法解密');

  // [9] 口令为空串等同于没给（避免"空口令加密"这种假安全）
  throws('空口令拒绝加密', () => M.writeMappingCsv(path.join(T, 'c.txt'), rows, { passphrase: '' }) && C.encryptText('x', ''), '需要口令');

  // [10] 损坏的容器必须全部受控报错。
  // 这些是真实会发生的：文件被截断、被编辑器另存、部分同步。
  // 关键是**不能**冒出 TypeError——用户看到 "Cannot read properties of null"
  // 完全无法判断发生了什么，还会被误当成程序 bug。
  const BROKEN = {
    '只有首行': 'PII-MAPPING-ENCRYPTED v1',
    '头部为 null': 'PII-MAPPING-ENCRYPTED v1\nnull',
    '头部为数组': 'PII-MAPPING-ENCRYPTED v1\n[1,2,3]',
    '头部为字符串': 'PII-MAPPING-ENCRYPTED v1\n"hello"',
    '头部为数字': 'PII-MAPPING-ENCRYPTED v1\n42',
    '头部为空对象': 'PII-MAPPING-ENCRYPTED v1\n{}',
    '完全不是容器': 'just some text',
  };
  for (const [label, content] of Object.entries(BROKEN)) {
    let err = null;
    try { C.decryptText(content, PW); } catch (e) { err = e; }
    check(`损坏容器[${label}]受控报错`,
      err !== null && err.constructor.name === 'Error'
      && /文件头已损坏|不是加密的映射库/.test(err.message),
      err ? `${err.constructor.name}: ${err.message.slice(0, 40)}` : '未抛错');
  }
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

console.log(`\nMAPPING_CRYPTO ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_MAPPING_CRYPTO_PASS');
