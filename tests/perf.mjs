// 性能测试：防止字符串拼接与重叠裁决退化为 O(n²)。
//
// 背景（2026-11-29）：redact 原先用「逐条 slice 拼接」做替换，复杂度
// O(替换数 × 文本长度)，256KB / 19k 条实测要 10.9 秒；_resolveOverlaps 用
// merged.some() 全量回扫，1MB / 7.7 万条时要 49 秒。两者都已优化。
//
// 本测试不追求绝对速度（机器差异大），而是断言**规模增长不超线性太多**：
// 文本翻 4 倍，耗时不 cand 涨 16 倍以上。这样能抓住 O(n²) 回归。
//
// 用法: node tests/perf.mjs

import { Engine } from '../packages/core/src/index.mjs';
import path from 'node:path';

const REPO = process.cwd();
const RULES = path.join(REPO, 'packages', 'core', 'rule_libraries', 'extended-fields.json');
const LINE = '姓名 张伟，身份证 110101199001011234，电话 13800138000，备注一段说明文字。\n';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}

/** 造指定大小的文本 */
function makeText(kb) {
  return LINE.repeat(Math.ceil((kb * 1024) / LINE.length));
}

/** 跑一次 redact，返回耗时毫秒 */
function timeRedact(engine, text, sid) {
  const t = process.hrtime.bigint();
  const r = engine.redact(text, sid, 'perf');
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  return { ms, n: r.n_replaced };
}

const engine = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });

console.log('[规模增长]');
// 64KB 与 256KB：后者是前者的 4 倍文本。若为 O(n²)，耗时应涨约 16 倍。
const small = makeText(64);
const large = makeText(256);

// 预热：让 JIT 与词表加载稳定，避免首次调用的编译开销污染比值
{
  const w = new Engine({ repoDir: REPO, dbPath: ':memory:', customRules: RULES });
  w.redact(makeText(16), w.registry.createSession(), 'warm');
}

const r1 = timeRedact(engine, small, engine.registry.createSession());
const r2 = timeRedact(engine, large, engine.registry.createSession());
const ratio = r2.ms / Math.max(r1.ms, 1);

console.log(`  64KB: ${r1.ms.toFixed(0)}ms (${r1.n} 处)`);
console.log(`  256KB: ${r2.ms.toFixed(0)}ms (${r2.n} 处)`);
console.log(`  增长比: ${ratio.toFixed(1)}×（文本 4×）`);

check('替换数量与文本成正比', r2.n > r1.n * 3, `${r1.n} -> ${r2.n}`);
// 线性应约 4×，留足余量到 9×；超过说明有平方项混进来
check('耗时增长接近线性（< 9×）', ratio < 9, `${ratio.toFixed(1)}×`);

console.log('\n[大文本可用性]');
// 1MB 必须在可接受的交互时间内完成（这是"单文件型"上限，不是理想值）
const huge = makeText(1024);
const r3 = timeRedact(engine, huge, engine.registry.createSession());
console.log(`  1MB: ${r3.ms.toFixed(0)}ms (${r3.n} 处)`);
check('1MB 在 30 秒内完成', r3.ms < 30_000, `${r3.ms.toFixed(0)}ms`);

console.log('\n[真实文档规模]');
// 常规 Office 文档的文本量远小于上面，应在百毫秒级
const normal = makeText(64);
const r4 = timeRedact(engine, normal, engine.registry.createSession());
console.log(`  64KB（典型文档上限）: ${r4.ms.toFixed(0)}ms`);
check('典型文档 < 2 秒', r4.ms < 2000, `${r4.ms.toFixed(0)}ms`);

console.log(`\nPERF ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_PERF_PASS');