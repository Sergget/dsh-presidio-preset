// worker：批量脱敏/还原的真实执行体。
//
// 跑在 worker_threads 里，主进程 UI 不冻结。
// 复用 @dsh-pii/core 的文档层与引擎，不重复实现任何识别/解析逻辑。
//
// 安全：进度消息只下发**掩码后的预览**，完整 PII 不下发到渲染进程。
//
// 为什么是 CommonJS：Electron 22 的主进程不支持 ESM（见 LAUNCH-NOTES.md），
// 而 worker 由主进程创建，跟随 CJS。@dsh-pii/core 是 ESM 包，
// 在 CJS 里只能通过动态 import() 加载，故整个主流程包在 main() 里。

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');

const { mode, files, outDir, whitelist, overwrite } = workerData;

const SUPPORTED = new Set([
  '.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm', '.eml', '.rtf',
  '.docx', '.xlsx', '.pptx', '.pdf', '.doc', '.xls',
]);

// @dsh-pii/core 是 ESM 包，CJS 下用动态 import 加载后挂到这里。
// 用一个对象承载，避免在每个函数参数里层层传递。
let CORE = null;

/**
 * 构造引擎，只传显式配置（不隐式读 preset，GUI 有自己的配置来源）。
 * @returns {object} Engine 实例
 */
function makeEngine() {
  const cfg = { dbPath: ':memory:' };
  if (Array.isArray(whitelist) && whitelist.length) cfg.whitelist = whitelist;
  return new CORE.Engine(cfg);
}

async function main() {
  // 动态加载 ESM 依赖（Electron 22 的 CJS 主进程无法静态 import）
  const coreMod = await import('@dsh-pii/core');
  const docsMod = await import('@dsh-pii/core/documents');
  const ioMod = await import('@dsh-pii/core/io');
  CORE = {
    Engine: coreMod.Engine ?? coreMod.default,
    extractUnits: docsMod.extractUnits,
    writeUnits: docsMod.writeUnits,
    READ_ONLY_EXTS: docsMod.READ_ONLY_EXTS,
    READ_ONLY_NOTES: docsMod.READ_ONLY_NOTES,
    outputPathFor: ioMod.outputPathFor,
    writeMappingCsv: ioMod.writeMappingCsv,
    findMappingFor: ioMod.findMappingFor,
    readMappingCsv: ioMod.readMappingCsv,
    restoreWithMap: ioMod.restoreWithMap,
    maskForPreview: ioMod.maskForPreview,
    placeholderType: ioMod.placeholderType,
  };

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
      const { units, writable, note } = await CORE.extractUnits(file);
      const isReadOnly = CORE.READ_ONLY_EXTS.includes(ext);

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
            if (summary.preview.length < 8) summary.preview.push({ type, masked: CORE.maskForPreview(orig, type) });
          }
        }
        summary.replaced += hits;
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'readonly', note: CORE.READ_ONLY_NOTES[ext], hits });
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
              const type = CORE.placeholderType(ph);
              rows.push({ placeholder: ph, original: orig });
              if (summary.preview.length < 8) summary.preview.push({ type, masked: CORE.maskForPreview(orig, type) });
            }
          }
        }
        // 覆盖写回：先写临时文件再原子 rename，避免中途失败留下半截文件
        if (overwrite) {
          const tmp = `${file}.pii-tmp`;
          await CORE.writeUnits(file, tmp, unitMap);
          fs.renameSync(tmp, file);
          if (rows.length) CORE.writeMappingCsv(file, rows);
          summary.ok++;
          parentPort.postMessage({ kind: 'file', ...base, status: 'redacted', replaced: rows.length, output: file, overwritten: true });
          continue;
        }
        const outPath = CORE.outputPathFor(file, 'redacted', outDir, null, outDir ? 'outdir' : 'sibling');
        await CORE.writeUnits(file, outPath, unitMap);
        if (rows.length) CORE.writeMappingCsv(outPath, rows);
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'redacted', replaced: rows.length, output: outPath });
      } else {
        // restore：映射查找规则由 core 统一
        const csv = CORE.findMappingFor(file);
        if (!csv) throw new Error('未找到映射文件');
        const map = CORE.readMappingCsv(csv);
        for (const u of units) {
          const { text, n } = CORE.restoreWithMap(u.text, map);
          if (n) { unitMap.set(u.key, text); summary.restored += n; }
        }
        if (overwrite) {
          const tmp = `${file}.pii-tmp`;
          await CORE.writeUnits(file, tmp, unitMap);
          fs.renameSync(tmp, file);
          summary.ok++;
          parentPort.postMessage({ kind: 'file', ...base, status: 'restored', restored: summary.restored, output: file, overwritten: true });
          continue;
        }
        const outPath = CORE.outputPathFor(file, 'restored', outDir, null, outDir ? 'outdir' : 'sibling');
        await CORE.writeUnits(file, outPath, unitMap);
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