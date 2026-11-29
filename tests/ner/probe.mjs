// NER 可行性探针：验证 ONNX 中文 NER 能否在 Node 里跑通，并测实际性能。
//
// 不接主流程，只回答三个问题：
//   1. onnxruntime-node 能否加载这个模型并推理？
//   2. 本机（i5-6400 / 4核）实际延迟多少？
//   3. 对 testdata_v2 的语料，识别结果与现有正则相比如何？
//
// 用法: node tests/ner/probe.mjs

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const REPO = process.cwd();
const MODEL_DIR = path.join(REPO, '.ner-probe', 'model');

const ort = await import('onnxruntime-node');
const ORT = ort.default ?? ort;

// ── 分词（BERT WordPiece，中文基本逐字） ────────────────────────────────────

/** 读 tokenizer.json，取出 vocab 与特殊 token */
function loadTokenizer(dir) {
  const tj = JSON.parse(fs.readFileSync(path.join(dir, 'tokenizer.json'), 'utf8'));
  const vocab = tj.model.vocab;
  const unk = tj.model.unk_token ?? '[UNK]';
  const cls = tj.post_processor?.special_tokens?.CLS?.id?.[0] ?? '[CLS]';
  const sep = tj.post_processor?.special_tokens?.SEP?.id?.[0] ?? '[SEP]';
  return { vocab, unk, cls, sep };
}

/**
 * 极简 BERT 分词：中文逐字 + 英文按 WordPiece 贪心最长匹配。
 * 这够验证链路；生产用 @huggingface/transformers 的 tokenizer 更稳妥。
 */
function tokenize(text, tok, maxLen = 512) {
  const ids = [tok.vocab[tok.cls]];
  const offsets = [-1]; // 每个 token 对应的原文字符区间起点

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    // 中文/标点：逐字
    if (/[一-鿿　-〿＀-￯]/.test(ch)) {
      const id = tok.vocab[ch] ?? tok.vocab[tok.unk];
      ids.push(id); offsets.push(i);
      continue;
    }
    // 空白：跳过（BERT 中文模型通常不需要）
    if (/\s/.test(ch)) continue;
    // 英文/数字：贪心最长匹配，最长 8 字符
    let matched = 0, matchedId = null;
    for (let len = Math.min(8, text.length - i); len > 0; len--) {
      const cand = text.slice(i, i + len);
      if (tok.vocab[cand] !== undefined) { matched = len; matchedId = tok.vocab[cand]; break; }
    }
    if (matchedId !== null) {
      ids.push(matchedId);
      for (let k = 0; k < matched; k++) offsets.push(i + k);
      i += matched - 1;
    } else {
      ids.push(tok.vocab[tok.unk]);
      offsets.push(i);
    }
  }
  ids.push(tok.vocab[tok.sep]);
  offsets.push(-1);

  const trimmed = ids.length > maxLen;
  return {
    ids: ids.slice(0, maxLen),
    offsets: offsets.slice(0, maxLen),
    truncated: trimmed,
  };
}

// ── 推理 ────────────────────────────────────────────────────────────────────

const LABELS = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'config.json'), 'utf8')).id2label;

/** 把 BIO/IOBES 标签序列解码为实体区间 */
function decodeEntities(labelIds, offsets, id2label) {
  const ents = [];
  let cur = null;

  const push = () => { if (cur && cur.start < cur.end) ents.push(cur); cur = null; };

  for (let k = 0; k < labelIds.length; k++) {
    const off = offsets[k];
    if (off < 0) continue; // 特殊 token
    const label = id2label[labelIds[k]] ?? 'O';
    if (label === 'O') { push(); continue; }

    const [tag, type] = label.split('-');
    if (tag === 'S') { push(); ents.push({ type, start: off, end: off + 1 }); continue; }
    if (tag === 'B') { push(); cur = { type, start: off, end: off + 1 }; continue; }
    if (tag === 'I') {
      if (cur && cur.type === type) cur.end = off + 1;
      else { push(); cur = { type, start: off, end: off + 1 }; }
      continue;
    }
    if (tag === 'E') {
      if (cur && cur.type === type) { cur.end = off + 1; push(); }
      else { push(); ents.push({ type, start: off, end: off + 1 }); }
      continue;
    }
    push();
  }
  push();
  return ents;
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

async function main() {
  console.log(`ONNX Runtime 版本: ${ORT.env?.versions?.common ?? '(未知)'}`);
  console.log(`模型目录: ${MODEL_DIR}\n`);

  const tok = loadTokenizer(MODEL_DIR);

  console.log('[1] 加载模型');
  let t = performance.now();
  const session = await ORT.InferenceSession.create(path.join(MODEL_DIR, 'model_quantized.onnx'), {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
  const loadMs = performance.now() - t;
  console.log(`  加载耗时: ${loadMs.toFixed(0)} ms`);
  console.log(`  输入: ${session.inputNames.join(', ')}`);
  console.log(`  输出: ${session.outputNames.join(', ')}\n`);

  // 测试样本：覆盖公文常见场景
  const SAMPLES = [
    '张三的身份证号是 110101199001011234，联系电话 13800138000。',
    '这项工作由市数据资源局牵头，李四同志负责具体落实。',
    '合肥市高新区管委会主任王建国出席会议并讲话。',
    '成稿时间定在 2026 年 12 月，请各部门提前准备。',
    '会议安排：上午听取汇报，下午分组讨论。',
    '联系人：张伟，单位：智数科技有限公司，地址：北京市朝阳区建国路 88 号。',
  ];

  console.log('[2] 推理与实体识别');
  const latencies = [];
  for (const text of SAMPLES) {
    const { ids, offsets, truncated } = tokenize(text, tok);

    const feeds = {
      input_ids: new ORT.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
      attention_mask: new ORT.Tensor('int64', BigInt64Array.from(ids.map(() => 1n)), [1, ids.length]),
      token_type_ids: new ORT.Tensor('int64', new BigInt64Array(ids.length), [1, ids.length]),
    };

    t = performance.now();
    const out = await session.run(feeds);
    const ms = performance.now() - t;
    latencies.push(ms);

    // 取 logits 并 argmax
    const logitsKey = session.outputNames.find((n) => n.toLowerCase().includes('logit')) ?? session.outputNames[0];
    const logits = out[logitsKey];
    const [, seqLen, numLabels] = logits.dims;
    const data = logits.data;

    const labelIds = [];
    for (let s = 0; s < seqLen; s++) {
      let best = 0, bestV = -Infinity;
      for (let l = 0; l < numLabels; l++) {
        const v = data[s * numLabels + l];
        if (v > bestV) { bestV = v; best = l; }
      }
      labelIds.push(best);
    }

    const ents = decodeEntities(labelIds, offsets, LABELS);
    const shown = ents.map((e) => `${e.type}:"${text.slice(e.start, e.end)}"`).join(', ');
    console.log(`  ${ms.toFixed(0).padStart(4)}ms ${truncated ? '[截断]' : ''} ${shown || '(无实体)'}`);
    console.log(`        原文: ${text}`);
  }

  console.log('\n[3] 性能汇总');
  const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
  const max = Math.max(...latencies);
  const min = Math.min(...latencies);
  console.log(`  首次加载: ${loadMs.toFixed(0)} ms`);
  console.log(`  单段延迟: 平均 ${avg.toFixed(0)} ms / 最快 ${min.toFixed(0)} ms / 最慢 ${max.toFixed(0)} ms`);
  console.log(`  样本数: ${latencies.length}`);

  const mem = process.memoryUsage();
  console.log(`  进程内存: RSS ${(mem.rss / 1048576).toFixed(0)} MB / heap ${(mem.heapUsed / 1048576).toFixed(0)} MB`);

  console.log('\n[4] 与现有正则的关系');
  console.log('  该模型标签体系为 OntoNotes（英文 NER），可映射的中文实体：');
  console.log('    PERSON → PERSON, ORG/GPE → ORGANIZATION, LOC → LOCATION, DATE → BIRTH_DATE 参考');
  console.log('  无法覆盖：身份证/手机号/银行卡/信用代码等——这些本就应该由正则的校验位算法处理');
  console.log('  结论：NER 是正则的补充（补人名/机构识别的语义判断），不是替代');
}

main().catch((e) => {
  console.error('探针失败:', e.message);
  console.error(e.stack?.split('\n').slice(0, 5).join('\n'));
  process.exit(1);
});
