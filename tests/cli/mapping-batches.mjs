// B3 映射库批次管理回归（PLAN-productization §7.1-B3）。
//
// 行为契约：
//   1. list 能读出版次的时间、条目数、涉及源文件、是否加密
//   2. 加密批次不带口令时：如实标记「需要口令」，而不是静默显示 0 条
//   3. prune **默认干跑**——只报告不删（映射是还原的唯一钥匙）
//   4. 只有 dryRun:false 才真删，且只删超期批次、保留未超期的
//   5. 索引读不到时间时退回文件 mtime；两者都没有则保守保留
//
// 用法: node tests/cli/mapping-batches.mjs

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const M = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'mapping.mjs')).href);
const await_crypto = await import(pathToFileURL(path.join(REPO, 'packages', 'core', 'src', 'mapping-crypto.mjs')).href);

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-batches-'));
const PW = 'batch-pass';
const rows = [{ placeholder: '⟦PII:PERSON:0001⟧', original: '钟丽娜' }];

/** 把某个批次的 createdAt 改成指定天数之前（索引可能已加密） */
function ageBatch(batch, days, passphrase = null) {
  const C = await_crypto;
  const idx = path.join(T, '.pii-mappings', `${batch}.index.json`);
  const raw = fs.readFileSync(idx, 'utf8');
  const obj = JSON.parse(C.isEncryptedText(raw) ? C.decryptText(raw, passphrase) : raw);
  obj.createdAt = new Date(Date.now() - days * 86400000).toISOString();
  const out = JSON.stringify(obj);
  fs.writeFileSync(idx, C.isEncryptedText(raw) ? C.encryptText(out, passphrase) : out, 'utf8');
}

try {
  // 造三个批次：明文旧、明文新、加密
  const a = M.writeMappingSet(T, 'old-plain', [{ file: 'x/a.txt', source: 'a.txt', ...rows[0] }]);
  const b = M.writeMappingSet(T, 'new-plain', [{ file: 'x/b.txt', source: 'b.txt', ...rows[0] }]);
  const c = M.writeMappingSet(T, 'encrypted', [{ file: 'x/c.txt', source: 'c.txt', ...rows[0] }], { passphrase: PW });
  ageBatch('old-plain', 60);
  ageBatch('encrypted', 60, PW);

  // [1] list 基本字段
  const list = M.listMappingBatches(T, PW);
  check('列出 3 个批次', list.length === 3, String(list.length));
  const byName = new Map(list.map((x) => [x.batch, x]));
  check('明文批次可读条目数', byName.get('old-plain')?.entries === 1, JSON.stringify(byName.get('old-plain')));
  check('源文件名被读出', byName.get('new-plain')?.files?.[0]?.source === 'b.txt',
    JSON.stringify(byName.get('new-plain')?.files));
  check('加密批次被标记', byName.get('encrypted')?.encrypted === true);
  check('时间按新→旧排序', list[0].batch === 'new-plain', list.map((x) => `${x.batch}@${x.createdAt}`).join(' | '));

  // [2] 不带口令时：加密批次如实标记，不谎报 0 条
  const noPw = M.listMappingBatches(T, null);
  const encNoPw = noPw.find((x) => x.batch === 'encrypted');
  check('缺口令时标记不可读', encNoPw?.readable === false, JSON.stringify(encNoPw));
  check('缺口令时不谎报条目数为 0', encNoPw?.entries === null, String(encNoPw?.entries));
  check('缺口令时说明原因', /口令/.test(encNoPw?.note || ''), encNoPw?.note);

  // [3] prune 默认干跑：只报告，不删
  const dry = M.pruneMappingBatches(T, { olderThanDays: 30, passphrase: PW });
  check('默认是干跑', dry.dryRun === true);
  check('干跑列出 2 个超期批次', dry.removed.length === 2, JSON.stringify(dry.removed));
  check('干跑保留 1 个', dry.kept.length === 1, JSON.stringify(dry.kept));
  check('干跑不删文件', fs.existsSync(path.join(T, '.pii-mappings', 'old-plain.csv')));
  check('干跑统计释放字节', dry.freedBytes > 0, String(dry.freedBytes));

  // [4] 显式 dryRun:false 才真删，且只删超期
  const real = M.pruneMappingBatches(T, { olderThanDays: 30, dryRun: false, passphrase: PW });
  check('真删报同样的批次', real.removed.length === 2, JSON.stringify(real.removed));
  check('超期批次已删', !fs.existsSync(path.join(T, '.pii-mappings', 'old-plain.csv')));
  check('超期索引已删', !fs.existsSync(path.join(T, '.pii-mappings', 'old-plain.index.json')));
  check('未超期批次保留', fs.existsSync(path.join(T, '.pii-mappings', 'new-plain.csv')));
  check('删后只剩 1 个批次', M.listMappingBatches(T, PW).length === 1);

  // [5] 索引导致时间读不到时退回 mtime（不能当超期直接删）
  const d = M.writeMappingSet(T, 'no-index', [{ file: 'x/d.txt', source: 'd.txt', ...rows[0] }]);
  fs.rmSync(d.indexPath);
  const r2 = M.pruneMappingBatches(T, { olderThanDays: 30 });
  check('无索引的批次按 mtime 判定（刚建的应保留）',
    !r2.removed.includes('no-index'), JSON.stringify(r2.removed));
  check('无索引批次仍在 kept 里', r2.kept.includes('no-index'), JSON.stringify(r2.kept));

  // [6] 空目录 / 不存在的目录不抛错
  check('不存在的目录返回空列表', M.listMappingBatches(path.join(T, 'nope')).length === 0);
  check('空目录清理不抛错', M.pruneMappingBatches(path.join(T, 'nope')).removed.length === 0);
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

console.log(`\nMAPPING_BATCHES ${pass} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL_MAPPING_BATCHES_PASS');
