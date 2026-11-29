// 路径鲁棒性测试：中文路径、空格、深层目录、特殊字符。
//
// 这些在 Windows 上是真实场景（HR 的文件多半叫「工资表 2026年2月.xlsx」），
// 但在最小化测试里容易被忽略。之前只做过手工验证，这里补成自动化。
//
// 用法: node tests/doc/paths.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractUnits, writeUnits } from '../../packages/core/src/documents/index.mjs';
import { outputPathFor, writeMappingCsv, readMappingCsv, restoreWithMap } from '../../packages/core/src/io.mjs';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');
const SAMPLE = '姓名 张伟，身份证 110101199001011234，电话 13800138000\n';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-paths-'));
const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });

/**
 * 在给定路径写样本、跑完整 redact，返回产物路径。
 * @param {string} filePath
 * @param {string} sid
 * @returns {Promise<{redacted: string, mapping: string|null}>}
 */
async function redactTo(filePath, sid) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, SAMPLE, 'utf8');

  const { units } = await extractUnits(filePath);
  const unitMap = new Map();
  const rows = [];
  const counters = {};
  for (const u of units) {
    const rd = engine.redact(u.text, sid, filePath, counters);
    if (rd.n_replaced) {
      unitMap.set(u.key, rd.text);
      for (const [ph, orig] of Object.entries(rd.restored || {})) rows.push({ placeholder: ph, original: orig });
    }
  }
  const out = outputPathFor(filePath, 'redacted');
  await writeUnits(filePath, out, unitMap);
  const mapping = writeMappingCsv(out, rows);
  return { redacted: out, mapping };
}

try {
  // 各样路径形态——都是 Windows 上真实会遇到的
  const CASES = [
    ['中文文件名', path.join(tmp, '工资表 2026年2月.txt')],
    ['中文目录', path.join(tmp, '人事档案', '在职', '花名册.txt')],
    ['空格与括号', path.join(tmp, '报表 (1) 副本.txt')],
    ['深层嵌套', path.join(tmp, 'a', 'b', 'c', 'd', 'e', 'f', 'deep.txt')],
    ['全角字符', path.join(tmp, '文件（测试）.txt')],
    ['井号与百分号', path.join(tmp, '名单#1 100%.txt')],
    ['单引号', path.join(tmp, "O'Brien 名单.txt")],
    ['长文件名', path.join(tmp, `${'长'.repeat(60)}.txt`)],
  ];

  for (const [label, file] of CASES) {
    console.log(`\n[${label}]`);
    const sid = engine.registry.createSession();
    let result;
    try {
      result = await redactTo(file, sid);
    } catch (e) {
      check(label, false, `抛异常: ${e.message}`);
      continue;
    }
    check(`${label} 产物已生成`, fs.existsSync(result.redacted), result.redacted);
    if (!fs.existsSync(result.redacted)) continue;

    const redText = fs.readFileSync(result.redacted, 'utf8');
    check(`${label} 已脱敏`, !redText.includes('张伟') && redText.includes('⟦PII:'), redText.slice(0, 60));
    check(`${label} 映射已生成`, result.mapping !== null && fs.existsSync(result.mapping));

    // 还原往返
    if (result.mapping) {
      const map = readMappingCsv(result.mapping);
      const { text, n } = restoreWithMap(redText, map);
      check(`${label} 还原无损`, n === 3 && text === SAMPLE, `n=${n}`);
    }
  }

  // 相对路径（CLI 常见用法）
  console.log('\n[相对路径]');
  const relDir = path.join(tmp, 'relative');
  fs.mkdirSync(relDir, { recursive: true });
  const oldCwd = process.cwd();
  process.chdir(relDir);
  try {
    const sid = engine.registry.createSession();
    const { units } = await extractUnits('样本.txt');
    void units;
  } catch (e) {
    // 文件不存在是预期的，这里只验证相对路径不会因编码出错
    check('相对路径不因编码报错', !/encoding|EILSEQ/i.test(e.message), e.message);
  } finally {
    process.chdir(oldCwd);
  }

  // outputPathFor 的路径推导在各种形态下都不应崩
  console.log('\n[输出路径推导]');
  for (const [label, file] of CASES) {
    let out;
    try {
      out = outputPathFor(file, 'redacted');
    } catch (e) {
      check(`${label} 路径推导`, false, e.message);
      continue;
    }
    check(`${label} 路径推导正确`,
      out.includes('-redacted') && out.endsWith(path.basename(file)),
      out);
  }

  // restore 的 -redacted 剥离在各种目录形态下都要对
  console.log('\n[restore 路径剥离]');
  const stripCases = [
    [path.join(tmp, 'x-redacted', 'x.txt'), path.join(tmp, 'x-restored', 'x.txt'), '源在 -redacted 目录内'],
    [path.join(tmp, 'y.txt'), path.join(tmp, 'y-restored', 'y.txt'), '源在普通目录'],
    [path.join(tmp, '2026年-redacted', '报表 1.txt'), path.join(tmp, '2026年-restored', '报表 1.txt'), '中文目录名'],
    // 文件名带后缀时：目录按剥离后的名字，文件名也剥掉后缀，整体仍是 <名>-restored/<名> 布局
    [path.join(tmp, 'z-redacted.txt'), path.join(tmp, 'z-restored', 'z.txt'), '文件名带 -redacted 后缀'],
  ];
  for (const [input, expected, label] of stripCases) {
    const got = outputPathFor(input, 'restored');
    check(label, got === expected, `got=${got} expected=${expected}`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nDOC_PATHS ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_DOC_PATHS_PASS');