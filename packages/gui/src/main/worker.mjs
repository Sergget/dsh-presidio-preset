// worker：批量脱敏/还原的真实执行体。
//
// 跑在 worker_threads 里，主进程 UI 不冻结。
// 复用 @dsh-pii/core 的文档层与引擎，不重复实现任何识别/解析逻辑。
//
// 安全：进度消息只下发**掩码后的预览**，完整 PII 不下发到渲染进程。

import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from '@dsh-pii/core';
import { extractUnits, writeUnits, READ_ONLY_EXTS, READ_ONLY_NOTES } from '@dsh-pii/core/documents';
import {
  outputPathFor, writeMappingCsv, findMappingFor, readMappingCsv, restoreWithMap, maskForPreview, placeholderType,
} from '@dsh-pii/core/io';

const { mode, files, outDir, whitelist } = workerData;

const SUPPORTED = new Set([
  '.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm', '.eml', '.rtf',
  '.docx', '.xlsx', '.pptx', '.pdf', '.doc', '.xls',
]);

/**
 * 构造引擎，只传显式配置（不隐式读 preset，GUI 有自己的配置来源）。
 * @returns {Engine}
 */
function makeEngine() {
  const cfg = { dbPath: ':memory:' };
  if (Array.isArray(whitelist) && whitelist.length) cfg.whitelist = whitelist;
  return new Engine(cfg);
}

async function main() {
  const engine = makeEngine();
  const sid = engine.registry.createSession();
  const summary = { total: 0, ok: 0, failed: 0, replaced: 0, restored: 0, entities: {}, preview: [], errors: [] };

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    summary.total++;
    const base = { index: i, total: files.length, file: path.basename(file) };

    try {
      const ext = path.extname(file).toLowerCase();
      if (!SUPPORTED.has(ext)) throw new Error(`不支持的格式 ${ext}`);
      const { units, writable, note } = await extractUnits(file);
      const isReadOnly = READ_ONLY_EXTS.includes(ext);

      // 只读格式：只检测不下发回写
      if (isReadOnly) {
        let hits = 0;
        for (const u of units) {
          const rd = engine.redact(u.text, sid, file);
          hits += rd.n_replaced;
          for (const [k, v] of Object.entries(rd.entity_counts)) summary.entities[k] = (summary.entities[k] || 0) + v;
          // 预览只放掩码
          for (const [ph, orig] of Object.entries(rd.restored || {})) {
            const [, type] = /⟦PII:([A-Z_]+):/.exec(ph) || [null, 'UNKNOWN'];
            if (summary.preview.length < 8) summary.preview.push({ type, masked: maskForPreview(orig, type) });
          }
        }
        summary.replaced += hits;
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'readonly', note: READ_ONLY_NOTES[ext], hits });
        continue;
      }

      const unitMap = new Map();
      if (mode === 'redact') {
        const counters = {};
        const rows = [];
        for (const u of units) {
          const rd = engine.redact(u.text, sid, file, counters);
          if (rd.n_replaced) {
            unitMap.set(u.key, rd.text);
            summary.replaced += rd.n_replaced;
            for (const [k, v] of Object.entries(rd.entity_counts)) summary.entities[k] = (summary.entities[k] || 0) + v;
            for (const [ph, orig] of Object.entries(rd.restored || {})) {
              const type = placeholderType(ph);
              rows.push({ placeholder: ph, original: orig });
              if (summary.preview.length < 8) summary.preview.push({ type, masked: maskForPreview(orig, type) });
            }
          }
        }
        const outPath = outputPathFor(file, 'redacted', outDir);
        await writeUnits(file, outPath, unitMap);
        if (rows.length) writeMappingCsv(outPath, rows);
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'redacted', replaced: rows.length, output: outPath });
      } else {
        // restore：映射查找规则由 core 统一
        const csv = findMappingFor(file);
        if (!csv) throw new Error('未找到映射文件');
        const map = readMappingCsv(csv);
        for (const u of units) {
          const { text, n } = restoreWithMap(u.text, map);
          if (n) { unitMap.set(u.key, text); summary.restored += n; }
        }
        const outPath = outputPathFor(file, 'restored', outDir);
        await writeUnits(file, outPath, unitMap);
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'restored', restored: summary.restored, output: outPath });
      }
    } catch (e) {
      summary.failed++;
      summary.errors.push({ file: path.basename(file), message: e.message });
      parentPort.postMessage({ kind: 'file', ...base, status: 'failed', error: e.message });
    }
  }

  parentPort.postMessage({ kind: 'summary', ...summary });
}

main().catch((e) => {
  parentPort.postMessage({ kind: 'fatal', message: e.message });
});