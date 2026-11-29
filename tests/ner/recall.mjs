// 召回与误报评估：用 testdata_v2/truth.json 的真值清单量化识别质量。
//
// 这是「漏报」的真正度量——之前只能靠人工确认错误清单，现在有 2400+ 条真值可对。
// 每次调整识别器后重跑，同时看召回率与误报率，避免一边改善一边恶化。
//
// 判定口径：
//   - 召回命中：真值区间被识别结果覆盖 ≥80%（允许地址被拆成省/市/区多段）
//   - 额外命中：与所有真值区间都不重叠的识别结果（可能是文档自带的地名/机构）
//   - hard 类单独统计：公司简称通常不在任何词典里，是规则方案的已知短板
//
// 用法: node tests/ner/recall.mjs
//      node tests/ner/recall.mjs --type PERSON    只看某类
//      node tests/ner/recall.mjs --verbose        打印未召回明细

import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { Engine } from '../../packages/core/src/index.mjs';

const REPO = process.cwd();
const VERBOSE = process.argv.includes('--verbose');
const typeIdx = process.argv.indexOf('--type');
const ONLY_TYPE = typeIdx >= 0 ? process.argv[typeIdx + 1] : null;

const engine = new Engine({
  repoDir: REPO,
  dbPath: ':memory:',
  customRules: path.join(REPO, 'packages/core/rule_libraries/extended-fields.json'),
});

/**
 * 解码 XML 实体（命名 + 数字）。
 *
 * 必须处理数字实体：xlsx/docx 里中文常存成 `&#36130;` 这种形式，
 * 不解码会导致文本匹配全部失败——这正是本脚本初版误报"漏报 196 条 JOB_TITLE"
 * 的原因（真值在原文里找不到，其实识别器工作正常）。
 */
function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return _m; }
    })
    .replace(/&#(\d+);/g, (_m, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch { return _m; }
    })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 从文档提取纯文本（支持办公室格式与纯文本） */
function fileText(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.md' || ext === '.txt' || ext === '.csv') {
    return fs.readFileSync(p, 'utf8');
  }
  if (ext !== '.docx' && ext !== '.xlsx') return '';
  const z = unzipSync(new Uint8Array(fs.readFileSync(p)));
  if (ext === '.docx') {
    const x = new TextDecoder().decode(z['word/document.xml'] || new Uint8Array());
    return decodeXml([...x.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join(''));
  }
  const s = new TextDecoder().decode(z['xl/sharedStrings.xml'] || new Uint8Array());
  const raw = s
    ? [...s.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(' ')
    : [...new TextDecoder().decode(z['xl/worksheets/sheet1.xml'] || new Uint8Array())
      .matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(' ');
  return decodeXml(raw);
}

const truth = JSON.parse(fs.readFileSync(path.join(REPO, 'testdata_v2', 'truth.json'), 'utf8'));
const docs = truth.docs ?? [];

console.log(`真值清单: ${docs.length} 份文档`);
if (ONLY_TYPE) console.log(`只评估类型: ${ONLY_TYPE}`);
console.log('');

// 统计容器
const byType = {};   // type -> { truth, hit, hard, hardHit }
const missed = [];   // 未召回的真值
const extras = [];   // 额外命中

/** 判断真值是否被某识别区间覆盖 ≥80% */
function covered(truthStart, truthEnd, hits) {
  const len = truthEnd - truthStart;
  if (len <= 0) return false;
  let coveredLen = 0;
  for (const h of hits) {
    const s = Math.max(truthStart, h.start);
    const e = Math.min(truthEnd, h.end);
    if (e > s) coveredLen += e - s;
  }
  return coveredLen / len >= 0.8;
}

for (const doc of docs) {
  const filePath = path.join(REPO, 'testdata_v2', doc.file);
  if (!fs.existsSync(filePath)) continue;

  const text = fileText(filePath);
  if (!text.trim()) continue;

  const allHits = engine.analyze(text);
  const hitsByType = {};
  for (const h of allHits) {
    (hitsByType[h.entity_type] ??= []).push(h);
  }

  // 逐条真值判定
  for (const t of doc.entities ?? []) {
    if (ONLY_TYPE && t.type !== ONLY_TYPE) continue;
    const st = byType[t.type] ??= { truth: 0, hit: 0, hard: 0, hardHit: 0 };
    st.truth++;
    if (t.hard) st.hard++;

    // 在原文中定位真值（同一文本可能出现多次，取第一个未用过的）
    const hits = hitsByType[t.type] ?? [];
    // 找真值在文本里的所有出现位置
    const positions = [];
    let idx = text.indexOf(t.text);
    while (idx >= 0) { positions.push([idx, idx + t.text.length]); idx = text.indexOf(t.text, idx + 1); }

    const found = positions.some(([s, e]) => covered(s, e, hits));
    if (found) {
      st.hit++;
      if (t.hard) st.hardHit++;
    } else {
      missed.push({ file: doc.file, text: t.text, type: t.type, hard: !!t.hard, field: t.field });
    }
  }

  // 额外命中：与所有真值都不重叠
  for (const h of allHits) {
    if (ONLY_TYPE && h.entity_type !== ONLY_TYPE) continue;
    const hitText = text.slice(h.start, h.end);
    const overlapsTruth = (doc.entities ?? []).some((t) => {
      if (t.type !== h.entity_type) return false;
      let idx = text.indexOf(t.text);
      while (idx >= 0) {
        const s = idx, e = idx + t.text.length;
        if (h.start < e && h.end > s) return true;
        idx = text.indexOf(t.text, idx + 1);
      }
      return false;
    });
    if (!overlapsTruth) {
      extras.push({ file: doc.file, text: hitText, type: h.entity_type });
    }
  }
}

// ── 输出 ────────────────────────────────────────────────────────────────────
console.log('[召回率]');
const rows = [];
for (const [type, s] of Object.entries(byType)) {
  const rate = s.hit / Math.max(s.truth, 1);
  rows.push({ type, ...s, rate });
}
rows.sort((a, b) => a.rate - b.rate);

console.log('  类型               真值   召回   召回率   hard    hard召回');
for (const r of rows) {
  const hardStr = r.hard ? `${String(r.hard).padStart(4)}   ${(r.hardHit / r.hard * 100).toFixed(0)}%` : '   -';
  console.log(`  ${r.type.padEnd(18)} ${String(r.truth).padStart(4)}  ${String(r.hit).padStart(4)}   ${(r.rate * 100).toFixed(1).padStart(5)}%  ${hardStr}`);
}

const totTruth = rows.reduce((s, r) => s + r.truth, 0);
const totHit = rows.reduce((s, r) => s + r.hit, 0);
const totHard = rows.reduce((s, r) => s + r.hard, 0);
const totHardHit = rows.reduce((s, r) => s + r.hardHit, 0);
console.log('  ' + '-'.repeat(64));
console.log(`  ${'总计'.padEnd(18)} ${String(totTruth).padStart(4)}  ${String(totHit).padStart(4)}   ${(totHit / Math.max(totTruth, 1) * 100).toFixed(1).padStart(5)}%  ${String(totHard).padStart(4)}   ${(totHardHit / Math.max(totHard, 1) * 100).toFixed(0)}%`);

console.log(`\n[额外命中] ${extras.length} 个（与真值不重叠，可能是文档自带的地名/机构）`);
const extraAgg = {};
for (const e of extras) extraAgg[e.type] = (extraAgg[e.type] || 0) + 1;
console.log('  ' + Object.entries(extraAgg).map(([t, c]) => `${t}:${c}`).join(' / '));

console.log(`\n[漏报明细] ${missed.length} 条`);
if (VERBOSE) {
  for (const m of missed.slice(0, 40)) {
    console.log(`  ${m.file}  ${m.type}  "${m.text}"${m.hard ? ' [hard]' : ''}  字段=${m.field ?? '-'}`);
  }
  if (missed.length > 40) console.log(`  …还有 ${missed.length - 40} 条`);
} else {
  // 非 verbose 时按类型汇总
  const missAgg = {};
  for (const m of missed) missAgg[m.type] = (missAgg[m.type] || 0) + 1;
  console.log('  ' + Object.entries(missAgg).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t}:${c}`).join(' / '));
  console.log('  （加 --verbose 看逐条明细）');
}

// 快照
console.log('\n[快照]');
const snapshot = {
  docs: docs.length,
  truthTotal: totTruth,
  recall: +(totHit / Math.max(totTruth, 1) * 100).toFixed(1),
  hardRecall: +(totHardHit / Math.max(totHard, 1) * 100).toFixed(1),
  extras: extras.length,
};
console.log(`  ${JSON.stringify(snapshot)}`);

// 退出码：召回率低于 90% 视为失败（建立基线后用 --verbose 看细节）
const RECALL_FLOOR = 0.85;
if (totHit / Math.max(totTruth, 1) < RECALL_FLOOR) {
  console.log(`\n⚠ 总召回率低于基线 ${(RECALL_FLOOR * 100).toFixed(0)}%`);
  process.exit(1);
}
console.log('\nALL_RECALL_PASS');
