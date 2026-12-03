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

// ── 超长行 ────────────────────────────────────────────────────────────────
// 真实场景：导出的 CSV 或从网页复制的文本常常整篇没有换行。
// 若某个识别器按行切分会得到一整段，若按字符回溯会退化。
console.log('\n[超长行]');
const longLine = LINE.trimEnd().repeat(20_000);   // 约 106 万字符（UTF-8 约 1.8MB）的单行
const r5 = timeRedact(engine, longLine, engine.registry.createSession());
console.log(`  单行 1MB（无换行）: ${r5.ms.toFixed(0)}ms (${r5.n} 处)`);
check('超长单行不加成爆炸（< 60 秒）', r5.ms < 60_000, `${r5.ms.toFixed(0)}ms`);
check('超长单行替换数合理', r5.n > 0, String(r5.n));

// ── 已知非线性边界（PLAN §7.1-C3）─────────────────────────────────────────
// 实测（2026-12-03，本机）：行式语料 64→128→256→512→1024KB 的增长比分别是
// 1.91× / 2.76× / 2.41× / 3.18×，单行 1MB→2MB 达 4.21×——线性应为 2×。
// 根因：_resolveOverlaps 里 merged.splice(at, 0, r) 每插入一次搬移整个数组，
// 整体是 O(n²)。1MB 约 8 秒，10MB 外推超过 20 分钟。
//
// 这里**不断言 10MB 能跑完**（它现在跑不完，断言只会得到一条永远红的用例），
// 而是把已知边界写成可复核的事实：超过 2MB 的单文件会明显变慢。
// 真要跑 10MB 请设 PII_PERF_HUGE=1，那条不在常规回归里。
const twoMb = LINE.repeat(Math.ceil((2048 * 1024) / LINE.length));
const r6 = timeRedact(engine, twoMb, engine.registry.createSession());
console.log(`  2MB: ${r6.ms.toFixed(0)}ms (${r6.n} 处)`);
// 门槛留足余量：同一台机器实测在 30–66 秒之间波动（取决于并行跑的其他套测试），
// 卡 60 秒会让这条用例变成随机红灯。这里要抓的是"退化成分钟级"，不是精确耗时。
check('2MB 仍在可用范围（< 90 秒）', r6.ms < 90_000, `${r6.ms.toFixed(0)}ms`);

if (process.env.PII_PERF_HUGE === '1') {
  console.log('\n[10MB 手动档 PII_PERF_HUGE=1]');
  const tenMb = LINE.repeat(Math.ceil((10 * 1024 * 1024) / LINE.length));
  const beforeMem = process.memoryUsage().heapUsed;
  const r7 = timeRedact(engine, tenMb, engine.registry.createSession());
  const heapMb = (process.memoryUsage().heapUsed - beforeMem) / 1024 / 1024;
  console.log(`  10MB: ${(r7.ms / 1000).toFixed(1)}s (${r7.n} 处, 堆增 ${heapMb.toFixed(0)}MB)`);
  check('10MB 能跑完（< 30 分钟）', r7.ms < 1_800_000, `${(r7.ms / 1000).toFixed(0)}s`);
  check('10MB 堆增长可控（< 2GB）', heapMb < 2048, `${heapMb.toFixed(0)}MB`);
} else {
  console.log('\n[10MB] 跳过（已知 O(n²) 边界，设 PII_PERF_HUGE=1 手动跑）');
}

console.log(`\nPERF ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
console.log('ALL_PERF_PASS');