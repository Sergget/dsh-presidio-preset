// "经大模型处理后还原"的场景测试。
//
// 这是最贴近真实用法的路径：
//
//   原始文件 → 脱敏 → 交给大模型 → 模型输出（改名/换目录/改格式）→ 还原
//
// 模型处理后，文件路径、文件名、甚至文件数量都可能变，占位符也可能被
// 搬进别的文件。此时「按产物路径找 .mapping.csv」必然失效。
// 本测试验证三种映射来源都能救回来：
//   1. 显式指定映射文件（-mapping xxx.csv）
//   2. 显式指定映射目录（-mapping .pii-mappings/）
//   3. 自动向上查找祖先目录的 .pii-mappings/
//
// 用法: node tests/cli/mapping-workflow.mjs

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

/** 跑 CLI */
function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-flow-'));
const SAMPLE_A = '姓名 张伟，身份证 110101199001011234，电话 13800138000\n';
const SAMPLE_B = '联系人 李建国，邮箱 lisi@example.com，手机 13900139000\n';

try {
  // ── 准备：一个目录里的两个文件 ──────────────────────────────────────────
  const srcDir = path.join(tmp, '原始资料');
  fs.mkdirSync(srcDir, { recursive: true });
  const a = path.join(srcDir, '员工甲.txt');
  const b = path.join(srcDir, '员工乙.txt');
  fs.writeFileSync(a, SAMPLE_A, 'utf8');
  fs.writeFileSync(b, SAMPLE_B, 'utf8');

  // ── 1. 脱敏整个目录 ────────────────────────────────────────────────────
  console.log('\n[1] 脱敏目录，生成批次映射库');
  const outDir = path.join(tmp, '脱敏输出');
  const r1 = run(['redact', srcDir, '-o', outDir]);
  check('脱敏成功', r1.code === 0, r1.stderr);

  const mapDir = path.join(outDir, '.pii-mappings');
  check('生成 .pii-mappings 目录', fs.existsSync(mapDir), mapDir);
  const mapFiles = fs.existsSync(mapDir) ? fs.readdirSync(mapDir) : [];
  const csvName = mapFiles.find((f) => f.endsWith('.csv'));
  const idxName = mapFiles.find((f) => f.endsWith('.index.json'));
  check('生成汇总 CSV', !!csvName, mapFiles.join(','));
  check('生成索引 JSON', !!idxName, mapFiles.join(','));

  if (idxName) {
    const idx = JSON.parse(fs.readFileSync(path.join(mapDir, idxName), 'utf8'));
    check('索引记录了两个文件', idx.files?.length === 2, JSON.stringify(idx.files?.map((f) => f.source)));
    check('索引含批次时间戳', typeof idx.batch === 'string' && idx.batch.length > 0);
  }

  const csvPath = path.join(mapDir, csvName);
  const csvText = fs.readFileSync(csvPath, 'utf8');
  check('汇总含两个文件的映射', /张伟/.test(csvText) && /李建国/.test(csvText),
    csvText.slice(0, 200));

  // ── 2. 模拟大模型处理：改名 + 换目录 + 改变文件数 ─────────────────────
  console.log('\n[2] 模拟大模型处理（改名/换目录/合并文件）');
  const redA = path.join(outDir, '员工甲-redacted.txt');
  const redB = path.join(outDir, '员工乙-redacted.txt');
  check('产物存在', fs.existsSync(redA) && fs.existsSync(redB));

  // 模型把两个文件的内容合并进一个全新的文件，放在完全不同的目录
  const llmDir = path.join(tmp, '模型输出', 'results', 'v2-final');
  fs.mkdirSync(llmDir, { recursive: true });
  const modelOut = path.join(llmDir, '总结报告（模型改写）.txt');
  const merged = `【模型整理后的汇总】\n\n第一段：${fs.readFileSync(redA, 'utf8').trim()}\n\n第二段：${fs.readFileSync(redB, 'utf8').trim()}\n`;
  fs.writeFileSync(modelOut, merged, 'utf8');
  check('模型输出含占位符', merged.includes('⟦PII:'), merged.slice(0, 120));

  // ── 3. 场景 A：显式指定映射文件 ────────────────────────────────────────
  console.log('\n[3] 显式指定映射 CSV 还原');
  const r3 = run(['restore', modelOut, '--mapping', csvPath, '-o', path.join(tmp, '还原1')]);
  check('还原成功', r3.code === 0, r3.stderr);
  const restored1 = path.join(tmp, '还原1', '总结报告（模型改写）-restored.txt');
  check('产物存在', fs.existsSync(restored1), fs.readdirSync(path.join(tmp, '还原1')).join(','));
  if (fs.existsSync(restored1)) {
    const t = fs.readFileSync(restored1, 'utf8');
    check('占位符清零', !t.includes('⟦PII:'), t.slice(0, 160));
    check('两个文件的 PII 都还原', t.includes('张伟') && t.includes('李建国'), t.slice(0, 200));
    check('身份证还原', t.includes('110101199001011234'));
    check('邮箱还原', t.includes('lisi@example.com'));
  }

  // ── 4. 场景 B：显式指定映射目录 ────────────────────────────────────────
  console.log('\n[4] 显式指定映射目录还原');
  const r4 = run(['restore', modelOut, '--mapping', mapDir, '-o', path.join(tmp, '还原2')]);
  check('还原成功', r4.code === 0, r4.stderr);
  const restored2 = path.join(tmp, '还原2', '总结报告（模型改写）-restored.txt');
  if (fs.existsSync(restored2)) {
    const t = fs.readFileSync(restored2, 'utf8');
    check('占位符清零', !t.includes('⟦PII:'));
    check('PII 全部还原', t.includes('张伟') && t.includes('李建国') && t.includes('13800138000'));
  } else {
    check('产物存在', false, '未生成');
  }

  // ── 5. 场景 C：不指定映射，靠祖先目录自动发现 ──────────────────────────
  console.log('\n[5] 自动向上查找映射库');
  // 把模型输出放进脱敏输出目录的子目录，应能被自动找到
  const nested = path.join(outDir, '模型处理后', '子目录');
  fs.mkdirSync(nested, { recursive: true });
  const nestedOut = path.join(nested, '改写后.txt');
  fs.writeFileSync(nestedOut, fs.readFileSync(redA, 'utf8'), 'utf8');
  const r5 = run(['restore', nestedOut, '-o', path.join(tmp, '还原3')]);
  check('自动发现映射成功', r5.code === 0, r5.stderr + r5.stdout.slice(-200));
  const restored3 = path.join(tmp, '还原3', '改写后-restored.txt');
  if (fs.existsSync(restored3)) {
    check('自动发现后还原正确', fs.readFileSync(restored3, 'utf8').includes('张伟'));
  }

  // ── 6. 找不到映射时应给出明确错误 ──────────────────────────────────────
  console.log('\n[6] 无映射时的错误提示');
  const orphanDir = path.join(tmp, '孤立文件');
  fs.mkdirSync(orphanDir, { recursive: true });
  const orphan = path.join(orphanDir, 'none.txt');
  fs.writeFileSync(orphan, '姓名 ⟦PII:PERSON:9999⟧', 'utf8');
  const r6 = run(['restore', orphan]);
  check('返回非零退出码', r6.code !== 0, `code=${r6.code}`);
  check('错误提示提到 --mapping', /--mapping/.test(r6.stderr), r6.stderr);
  check('错误提示列出查找范围', /查找过/.test(r6.stderr), r6.stderr);

  // ── 7. 映射冲突应被报告 ────────────────────────────────────────────────
  console.log('\n[7] 指定不存在的映射路径');
  const r7 = run(['restore', modelOut, '--mapping', path.join(tmp, '不存在.csv')]);
  check('报错退出', r7.code !== 0);
  check('提示路径不存在', /不存在/.test(r7.stderr), r7.stderr);

  // ── 8. 跨批次重号：必须跳过而不是猜错人 ────────────────────────────────
  // 每次脱敏的占位符都从 0001 开始，两批合并后同一占位符会指向不同原文。
  // 这里断言「宁可留占位符，也不能把 A 的原文填进 B 的文件」。
  console.log('\n[8] 跨批次重号不猜错原文');
  const d8 = path.join(tmp, '两批');
  const s8a = path.join(d8, '批A');
  const s8b = path.join(d8, '批B');
  const o8 = path.join(d8, '输出');
  fs.mkdirSync(s8a, { recursive: true });
  fs.mkdirSync(s8b, { recursive: true });
  fs.writeFileSync(path.join(s8a, 'a.txt'), '甲方 13800138000。\n', 'utf8');
  fs.writeFileSync(path.join(s8b, 'b.txt'), '乙方 13900139000。\n', 'utf8');
  run(['redact', s8a, '-o', o8]);
  run(['redact', s8b, '-o', o8]);
  // 模拟模型把 b 的产物改名搬到别处
  const m8 = path.join(d8, '模型输出');
  fs.mkdirSync(m8, { recursive: true });
  const bOut = path.join(m8, '重要.txt');
  fs.writeFileSync(bOut, fs.readFileSync(path.join(o8, 'b-redacted.txt'), 'utf8'), 'utf8');
  const r8 = run(['restore', bOut, '--mapping', path.join(o8, '.pii-mappings')]);
  const got8 = fs.readFileSync(path.join(m8, '重要-restored', '重要.txt'), 'utf8');
  check('不把另一批的原文填进来', !got8.includes('13800138000'), got8);
  check('占位符原样保留', got8.includes('⟦PII:PHONE_NUMBER:0001⟧'), got8);
  check('提示有占位符未还原', /没有在映射里找到|未还原|原样保留/.test(r8.stdout), r8.stdout.slice(-300));
  check('提示说明冲突原因', /重号|指向不同原文/.test(r8.stdout), r8.stdout.slice(-400));

  // 指定单个批次文件就能正确还原——这是冲突提示里给出的处置办法。
  // 按索引里的产物名定位 b 那一批，不靠文件名排序（批次名带 -2 后缀时排序会变）。
  const setDir8 = path.join(o8, '.pii-mappings');
  const bBatch = fs.readdirSync(setDir8)
    .filter((n) => n.endsWith('.index.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(setDir8, n), 'utf8')))
    .find((idx) => idx.files.some((f) => f.output.endsWith('b-redacted.txt')));
  check('索引能定位 b 的批次', Boolean(bBatch), JSON.stringify(bBatch));
  const r8b = run(['restore', bOut, '--mapping', path.join(setDir8, `${bBatch.batch}.csv`)]);
  check('指定单批次后退回码 0', r8b.code === 0, r8b.stderr);
  const got8b = fs.readFileSync(path.join(m8, '重要-restored', '重要.txt'), 'utf8');
  check('指定单批次后还原正确', /13900139000/.test(got8b), got8b);

  // ── 9. 映射库不能被当成输入再处理一遍 ──────────────────────────────────
  // 否则会把明文原文当正文"My 脱敏"，还生成 xxx.mapping.csv.mapping.csv 套娃。
  console.log('\n[9] 映射库不参与输入展开');
  const r9 = run(['redact', o8]);
  check('不处理 .pii-mappings 里的 csv', !/\.pii-mappings/i.test(r9.stdout), r9.stdout.slice(0, 300));
  check('不处理 .mapping.csv', !/\.mapping\.csv/.test(r9.stdout), r9.stdout.slice(0, 300));

  // ── 10. 覆盖写回也必须进批次映射库 ─────────────────────────────────────
  // 覆盖后文件名不变，但交给大模型后路径照样会变，没有批次库就还原不了。
  console.log('\n[10] 覆盖写回也写批次映射库');
  const d10 = path.join(tmp, '覆盖');
  fs.mkdirSync(d10, { recursive: true });
  const f10 = path.join(d10, 'x.txt');
  fs.writeFileSync(f10, '联系人 13700137000。\n', 'utf8');
  const r10 = run(['redact', f10, '--overwrite', '--force']);
  check('覆盖成功', r10.code === 0, r10.stderr);
  check('生成批次映射库', /批次映射库/.test(r10.stdout), r10.stdout.slice(-300));
  const setDir10 = path.join(d10, '.pii-mappings');
  check('批次库目录存在', fs.existsSync(setDir10));
  if (fs.existsSync(setDir10)) {
    const csvs10 = fs.readdirSync(setDir10).filter((n) => n.endsWith('.csv'));
    check('批次库内有映射', csvs10.length === 1, JSON.stringify(csvs10));
    // 覆盖后的文件改名搬走后仍能用批次库还原
    const moved = path.join(d10, '已改名.txt');
    fs.renameSync(f10, moved);
    const r10b = run(['restore', moved, '--mapping', setDir10]);
    check('覆盖产物改名后可还原', /13700137000/.test(fs.readFileSync(path.join(d10, '已改名-restored', '已改名.txt'), 'utf8')),
      r10b.stderr + r10b.stdout.slice(-200));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nMAPPING_WORKFLOW ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_MAPPING_WORKFLOW_PASS');
