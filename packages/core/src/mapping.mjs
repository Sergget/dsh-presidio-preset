// 映射库：脱敏产生的「占位符 → 原文」集合，独立于文件路径存放。
//
// 为什么需要它：真实工作流是
//
//     原始文件 → 脱敏 → 交给大模型处理 → 拿到结果 → 还原
//
// 大模型处理后的文件**路径、文件名、甚至文件数量都可能变了**，占位符也可能
// 散落到别的文件里。此时按「文件旁找 .mapping.csv」的规则必然找不到映射。
//
// 因此提供三种还原入口：
//   1. 单文件映射  `<产物>.mapping.csv`（默认，紧邻产物）
//   2. 目录映射    `<目录>/.pii-mappings/` 下汇总该次脱敏的全部映射
//   3. 映射库文件  任意位置的单个 .csv，由用户显式指定
//
// 三者格式完全一致（同一份 CSV schema），可以互相替代——用户手上有哪个就用哪个。

import fs from 'node:fs';
import path from 'node:path';

/** 占位符正则 */
export const PH_RE = /⟦PII:([A-Z_]+):(\d+)⟧/g;

/** 目录级映射的存放子目录名 */
export const MAPPING_DIR_NAME = '.pii-mappings';

/** CSV 表头，读写共用 */
export const MAPPING_HEADER = 'idx,ptype,placeholder,original';

/**
 * 取占位符的实体类型。
 * @param {string} ph
 * @returns {string}
 */
export function placeholderType(ph) {
  const m = /⟦PII:([A-Z_]+):/.exec(ph);
  return m ? m[1] : 'UNKNOWN';
}

/**
 * 解析一行 CSV（支持双引号与内部 "" 转义）。
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
    } else if (ch === '"') {
      q = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else cur += ch;
  }
  cells.push(cur);
  return cells;
}

/**
 * 把映射行序列化为 CSV 文本（含 BOM，Excel 可直接打开）。
 * @param {Array<{placeholder: string, original: string}>} rows
 * @returns {string}
 */
export function serializeMapping(rows) {
  const esc = (s) => (/[",\r\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
  const body = [MAPPING_HEADER]
    .concat(rows.map((r, i) => [i, placeholderType(r.placeholder), esc(r.placeholder), esc(r.original)].join(',')))
    .join('\r\n');
  return `﻿${body}\r\n`;
}

/**
 * 解析映射 CSV 文本为 Map<占位符, 原文>。
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseMapping(text) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const map = new Map();
  // 首行是表头；若首行不像表头（没有 placeholder 字样）也按数据读，容错
  const start = lines.length && /placeholder/i.test(lines[0]) ? 1 : 0;
  for (const line of lines.slice(start)) {
    const [, , ph, orig] = parseCsvLine(line);
    if (ph) map.set(ph, orig ?? '');
  }
  return map;
}

/**
 * 写单个映射文件（紧邻产物）。
 * @param {string} outPath 产物路径，映射写成 `<outPath>.mapping.csv`
 * @param {Array<{placeholder: string, original: string}>} rows
 * @returns {string|null}
 */
export function writeMappingCsv(outPath, rows) {
  if (!rows.length) return null;
  const p = `${outPath}.mapping.csv`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, serializeMapping(rows), 'utf8');
  return p;
}

/**
 * 写目录级映射集合：在 rootDir/.pii-mappings/ 下按批次汇总。
 *
 * 用途：一次脱敏处理「一批文件 / 一个目录」时，产出一个汇总映射，
 * 还原时不依赖任何单个文件的路径——用户把大模型处理后的文件随便放哪都行。
 *
 * @param {string} rootDir 批次根目录
 * @param {string} batchName 批次名（通常用时间戳）
 * @param {Array<{file: string, source: string, placeholder: string, original: string}>} records
 * @returns {{dir: string, file: string, indexPath: string}|null}
 */
export function writeMappingSet(rootDir, batchName, records) {
  if (!records.length) return null;
  const dir = path.join(rootDir, MAPPING_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });

  // 1. 汇总 CSV：所有文件的映射合一（占位符本身全局唯一，直接合并即可）
  const csvPath = path.join(dir, `${batchName}.csv`);
  fs.writeFileSync(csvPath, serializeMapping(records), 'utf8');

  // 2. 索引 JSON：记录这次处理了哪些源文件、各自产出在哪
  const index = {
    batch: batchName,
    createdAt: new Date().toISOString(),
    rootDir,
    files: [...new Map(records.map((r) => [
      r.file,
      { source: r.source, output: r.file, count: records.filter((x) => x.file === r.file).length },
    ])).values()],
  };
  const indexPath = path.join(dir, `${batchName}.index.json`);
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), 'utf8');

  return { dir, file: csvPath, indexPath };
}

/**
 * 读一个映射 CSV。
 * @param {string} csvPath
 * @returns {Map<string, string>}
 */
export function readMappingCsv(csvPath) {
  return parseMapping(fs.readFileSync(csvPath, 'utf8'));
}

/**
 * 收集一个目录下所有可用的映射来源（统一返回可读的 Map）。
 *
 * 支持：
 *   - 目录本身是 .pii-mappings → 读其中所有 .csv
 *   - 目录下所有 *.mapping.csv（递归）
 *   - 目录下的 .pii-mappings/*.csv（递归）
 *
 * 多个来源会**合并**——不同批次的占位符可能重号，冲突时以先读到的为准，
 * 并在返回值里报告冲突数，由调用方决定是否提示用户。
 *
 * @param {string} dir
 * @returns {{map: Map<string,string>, sources: string[], conflicts: number}}
 */
export function collectMappingsInDir(dir) {
  const map = new Map();
  const sources = [];
  let conflicts = 0;

  const csvFiles = [];
  const walk = (d, depth = 0) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        // 跳过明显与映射无关的大目录，避免全盘扫描
        if (e.name === 'node_modules' || e.name === '.git') continue;
        walk(p, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.csv')
        && (e.name.endsWith('.mapping.csv') || d.endsWith(MAPPING_DIR_NAME))) {
        csvFiles.push(p);
      }
    }
  };
  walk(dir);
  csvFiles.sort();

  for (const f of csvFiles) {
    let m;
    try { m = readMappingCsv(f); } catch { continue; }
    sources.push(f);
    for (const [k, v] of m) {
      if (map.has(k) && map.get(k) !== v) conflicts++;
      if (!map.has(k)) map.set(k, v);
    }
  }
  return { map, sources, conflicts };
}

/**
 * 为还原定位映射。按优先级依次尝试：
 *
 *   1. 显式指定的映射来源（文件 / 目录），最高优先级
 *   2. 产物附近的 <file>.mapping.csv
 *   3. 产物祖先目录里的 .pii-mappings/*.csv
 *
 * @param {string} file 待还原文件
 * @param {string|null} explicit 用户显式指定的映射文件或目录
 * @returns {{map: Map<string,string>, sources: string[], conflicts: number, via: string}}
 * @throws 找不到任何映射时抛出
 */
export function resolveMapping(file, explicit = null) {
  // 1. 显式来源
  if (explicit) {
    const st = fs.existsSync(explicit) ? fs.statSync(explicit) : null;
    if (!st) throw new Error(`指定的映射路径不存在: ${explicit}`);
    if (st.isDirectory()) {
      const r = collectMappingsInDir(explicit);
      if (!r.map.size) throw new Error(`目录内没有找到映射文件: ${explicit}`);
      return { ...r, via: 'explicit-dir' };
    }
    const map = readMappingCsv(explicit);
    return { map, sources: [explicit], conflicts: 0, via: 'explicit-file' };
  }

  // 2. 产物旁边
  const sibling = `${file}.mapping.csv`;
  if (fs.existsSync(sibling)) {
    return { map: readMappingCsv(sibling), sources: [sibling], conflicts: 0, via: 'sibling' };
  }

  // 3. 向上找 .pii-mappings（最多 5 层）
  let dir = path.dirname(file);
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, MAPPING_DIR_NAME);
    if (fs.existsSync(candidate)) {
      const r = collectMappingsInDir(candidate);
      if (r.map.size) return { ...r, via: 'ancestor-set' };
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }

  throw new Error(`未找到映射文件。可用 --mapping 指定映射 CSV 或包含映射的目录（查找过: ${sibling} 及其祖先目录）`);
}

/**
 * 用映射还原文本。
 * @param {string} text
 * @param {Map<string,string>} map
 * @returns {{text: string, n: number}}
 */
export function restoreWithMap(text, map) {
  let n = 0;
  const out = text.replace(PH_RE, (ph) => {
    const orig = map.get(ph);
    if (orig === undefined) return ph;
    n++;
    return orig;
  });
  return { text: out, n };
}

/**
 * 映射文件路径（紧邻产物）。
 * @param {string} outPath
 * @returns {string}
 */
export function mappingPathFor(outPath) {
  return `${outPath}.mapping.csv`;
}

/**
 * 兼容旧接口：在产物附近找映射。
 * @param {string} file
 * @returns {string|null}
 */
export function findMappingFor(file) {
  try {
    const r = resolveMapping(file);
    return r.sources[0] ?? null;
  } catch {
    return null;
  }
}
