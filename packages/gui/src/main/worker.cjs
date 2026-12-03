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

const { mode, files, outDir, whitelist, overwrite, mappingSource, rulesFile, passphrase } = workerData;

const SUPPORTED = new Set([
  '.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm', '.eml', '.rtf',
  '.docx', '.xlsx', '.pptx', '.pdf', '.doc', '.xls',
]);

/** 目录级映射库的子目录名，与 core 的 MAPPING_DIR_NAME 一致 */
const MAPPING_DIR_NAME = '.pii-mappings';

/**
 * 递归展开输入：GUI 允许用户直接拖文件夹。
 *
 * worker 收到的 `files` 可能是目录（用户点「选择文件夹」或拖入文件夹），
 * 必须在这里展开——否则 `path.extname(dir)` 是空串，直接把整个目录
 * 判成"不支持的格式"而失败。
 *
 * 过滤只在**目录展开**时生效：目录里混着 .exe/.zip 之类很常见，统统报错
 * 毫无意义。但用户**显式指定**的文件一律原样保留，让下游照常报
 * "不支持的格式"——静默跳过用户点名要处理的文件比报错更糟。
 *
 * @param {string[]} inputs 文件或目录
 * @returns {string[]} 实际要处理的文件
 */
function expandInputs(inputs) {
  const out = [];
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      let names;
      try { names = fs.readdirSync(p); } catch { return; }
      for (const name of names) {
        if (/(^|-)(redacted|restored)$/.test(name)) continue;
        if (name === MAPPING_DIR_NAME) continue;
        walk(path.join(p, name));
      }
      return;
    }
    if (path.basename(p).endsWith('.mapping.csv')) return;
    if (SUPPORTED.has(path.extname(p).toLowerCase())) out.push(p);
  };
  for (const i of inputs) {
    let st;
    try { st = fs.statSync(i); } catch { out.push(i); continue; }  // 交给下游报"不存在"
    if (st.isDirectory()) walk(i);
    else out.push(i);   // 显式文件：不过滤，让下游判定
  }
  return out;
}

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
  // CLI --rules 对齐：JSON 正则规则文件（CustomRuleSet sources 支持 ; 分隔多路径）
  if (typeof rulesFile === 'string' && rulesFile.trim()) cfg.customRules = rulesFile.trim();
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
    readMappingCsv: ioMod.readMappingCsv,
    restoreWithMap: ioMod.restoreWithMap,
    resolveMapping: ioMod.resolveMapping,
    inspectPlaceholders: ioMod.inspectPlaceholders,
    findNearPlaceholders: ioMod.findNearPlaceholders,
    writeMappingSet: coreMod.writeMappingSet,
    maskForPreview: ioMod.maskForPreview,
    placeholderType: ioMod.placeholderType,
  };

  // 用户可能拖入文件夹，worker 必须自己展开（与 CLI 口径一致）
  const workFiles = expandInputs(files);

  const engine = makeEngine();
  const sid = engine.registry.createSession();
  const summary = { total: 0, ok: 0, failed: 0, replaced: 0, restored: 0, entities: {}, preview: [], errors: [] };

  // 批次映射记录：脱敏结束后汇总成 .pii-mappings/，与 CLI 同格式。
  // 没有它，「脱敏 → 大模型处理 → 还原」在 GUI 上根本走不通——
  // 模型一改名换目录，按产物路径找映射必然失败。
  const batchRecords = [];

  for (let i = 0; i < workFiles.length; i++) {
    const file = workFiles[i];
    summary.total++;
    const base = { index: i, total: workFiles.length, file: path.basename(file) };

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

      // ISSUES#5：scan 模式——与 readonly 同口径（只统计不落盘），但对可写
      // 格式也生效。用户先看「会脱多少」再决定要不要真跑，避免覆盖原文件
      // 之后才发现误伤。
      if (mode === 'scan') {
        let hits = 0;
        const genericSkipped = {};
        for (const u of units) {
          const rd = engine.redact(u.text, sid, file);
          hits += rd.n_replaced;
          for (const [k, v] of Object.entries(rd.entity_counts)) summary.entities[k] = (summary.entities[k] || 0) + v;
          for (const [k, v] of Object.entries(rd.skipped_generic || {})) {
            genericSkipped[k] = (genericSkipped[k] || 0) + v;
          }
          for (const [ph, orig] of Object.entries(rd.restored || {})) {
            const [, type] = /⟦PII:([A-Z_]+):/.exec(ph) || [null, 'UNKNOWN'];
            if (summary.preview.length < 8) summary.preview.push({ type, masked: CORE.maskForPreview(orig, type) });
          }
        }
        summary.replaced += hits;
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'scanned', hits, skippedGeneric: genericSkipped });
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
          if (rows.length) CORE.writeMappingCsv(file, rows, { passphrase });
          for (const r of rows) batchRecords.push({ file, source: file, ...r });
          summary.ok++;
          parentPort.postMessage({ kind: 'file', ...base, status: 'redacted', replaced: rows.length, output: file, overwritten: true });
          continue;
        }
        const outPath = CORE.outputPathFor(file, 'redacted', outDir, null, outDir ? 'outdir' : 'sibling');
        await CORE.writeUnits(file, outPath, unitMap);
        if (rows.length) {
          CORE.writeMappingCsv(outPath, rows, { passphrase });
          for (const r of rows) batchRecords.push({ file: outPath, source: file, ...r });
        }
        summary.ok++;
        parentPort.postMessage({ kind: 'file', ...base, status: 'redacted', replaced: rows.length, output: outPath });
      } else {
        // restore：映射来源由 core 统一解析（显式 / 产物旁 / 祖先 .pii-mappings）。
        // GUI 的「映射来源」选择框对齐 CLI --mapping：大模型改了文件名/目录后，
        // 用户在这里手动指向映射文件或批次库目录。
        const found = CORE.resolveMapping(file, mappingSource || null, passphrase || null);
        const map = found.map;
        // 逐文件计数：summary.restored 是累计值，直接用它下发会把
        // 前几个文件的还原数累加到当前文件上，UI 显示的数字是错的。
        let restoredHere = 0;
        const unresolved = [];
        const near = [];
        for (const u of units) {
          const { text, n } = CORE.restoreWithMap(u.text, map);
          if (n) { unitMap.set(u.key, text); restoredHere += n; }
          const insp = CORE.inspectPlaceholders(u.text, map);
          for (const ph of insp.missing) {
            if (!unresolved.includes(ph)) unresolved.push(ph);
          }
          // B2 写侧预检：被模型改坏的占位符既不命中还原正则，也不进 missing，
          // 只报候选供用户核对，绝不自动替换（猜错等于填错人的资料）。
          for (const item of CORE.findNearPlaceholders(u.text, map)) {
            if (!near.some((x) => x.found === item.found)) near.push(item);
          }
        }
        summary.restored += restoredHere;
        if (overwrite) {
          const tmp = `${file}.pii-tmp`;
          await CORE.writeUnits(file, tmp, unitMap);
          fs.renameSync(tmp, file);
          summary.ok++;
          parentPort.postMessage({
            kind: 'file', ...base, status: 'restored', restored: restoredHere,
            unresolved, nearPlaceholders: near, output: file, overwritten: true,
          });
          continue;
        }
        const outPath = CORE.outputPathFor(file, 'restored', outDir, null, outDir ? 'outdir' : 'sibling');
        await CORE.writeUnits(file, outPath, unitMap);
        summary.ok++;
        parentPort.postMessage({
          kind: 'file', ...base, status: 'restored', restored: restoredHere,
          unresolved, nearPlaceholders: near, output: outPath,
        });
      }
    } catch (e) {
      summary.failed++;
      summary.errors.push({ file: path.basename(file), message: e.message });
      parentPort.postMessage({ kind: 'file', ...base, status: 'failed', error: e.message });
    }
  }

  // 批次映射库：脱敏结束后汇总一处，格式与 CLI 完全一致。
  // 落点选「输出目录」优先，否则用第一个文件的父目录——
  // 这样还原时靠祖先查找就能命中，用户不必记住路径。
  let mappingSet = null;
  if (mode === 'redact' && batchRecords.length) {
    const setRoot = outDir
      ? path.resolve(outDir)
      : path.dirname(path.resolve(workFiles[0]));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try {
      mappingSet = CORE.writeMappingSet(setRoot, stamp, batchRecords, { passphrase });
    } catch (e) {
      summary.errors.push({ file: '(映射库)', message: `批次映射库写入失败：${e.message}` });
    }
  }

  parentPort.postMessage({ kind: 'summary', ...summary, mappingSet });
}

main().catch((e) => {
  parentPort.postMessage({ kind: 'fatal', message: e.message });
});