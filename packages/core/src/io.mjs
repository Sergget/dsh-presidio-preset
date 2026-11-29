// 映射文件与输出路径的共用逻辑。
//
// CLI 与 GUI worker 都要做同样的事：算输出路径、读写映射 CSV、还原占位符。
// 之前各自实现一份，改一处忘另一处就会导致两端口径漂移（例如 -redacted 剥离规则）。
// 统一收到 core，两端只调用。
//
// 映射文件含**明文原文**，等同还原钥匙：必须与脱敏产物可分离保管。

import fs from 'node:fs';
import path from 'node:path';

/** 占位符正则，与 engine 输出格式一致。 */
export const PH_RE = /⟦PII:([A-Z_]+):(\d+)⟧/g;

/**
 * 从占位符取实体类型。
 * @param {string} ph
 * @returns {string}
 */
export function placeholderType(ph) {
  const m = /⟦PII:([A-Z_]+):/.exec(ph);
  return m ? m[1] : 'UNKNOWN';
}

/**
 * 计算输出路径。
 *
 * 默认布局：源文件旁 `<名>-<suffix>/<原文件名>`——保持文件名与扩展名不变，
 * 便于找回对应关系。
 *
 * restore 的输入常位于 `x-redacted/` 目录内，此时输出应回到同级的 `x-restored/`，
 * 而不是在 `-redacted` 里再套一层。
 *
 * @param {string} file     源文件
 * @param {string} suffix   'redacted' | 'restored'
 * @param {string|null} outDir   显式输出根（扁平命名）
 * @param {string|null} baseDir  批量时的基准目录，用于在 outDir 下保留相对结构
 * @returns {string}
 */
/**
 * 输出模式。
 *
 *   'sibling'    源文件旁 <名>-<suffix>/<原文件名>（默认）
 *   'outdir'     写入 -o 指定的目录，文件名加 -<suffix> 后缀（批量时不覆盖同名）
 *   'overwrite'  直接覆盖原文件（不产生副本，靠调用方先做备份）
 *
 * @typedef {'sibling'|'outdir'|'overwrite'} OutputMode
 */

/**
 * 计算输出路径。
 *
 * sibling（默认）：源文件旁 `<名>-<suffix>/<原文件名>`——保持文件名与扩展名不变，
 * 便于找回对应关系。restore 的输入常位于 `x-redacted/` 目录内，此时输出回到
 * 同级的 `x-restored/`，而不是在 `-redacted` 里再套一层。
 *
 * outdir：写入指定根目录，保留相对结构（批量时避免同名文件互相覆盖），
 * 文件名加 `-<suffix>` 后缀以便与原文件区分。
 *
 * overwrite：直接返回原路径，调用方自行保证备份与原子替换。
 *
 * @param {string} file     源文件
 * @param {string} suffix   'redacted' | 'restored'
 * @param {string|null} outDir   显式输出根
 * @param {string|null} baseDir  批量时的基准目录，用于在 outDir 下保留相对结构
 * @param {OutputMode} mode      输出模式，默认 'sibling'
 * @returns {string}
 */
export function outputPathFor(file, suffix, outDir = null, baseDir = null, mode = null) {
  // 未显式给 mode 时按 outDir 是否提供推断，保持旧调用点行为不变
  const m = mode ?? (outDir ? 'outdir' : 'sibling');

  if (m === 'overwrite') return file;

  const ext = path.extname(file);
  let stem = path.basename(file, ext);
  let base = path.dirname(file);
  // 目录名与文件名可能各自带 -redacted，需要分别记录剥离结果：
  //   dirStem  用于生成 <dirStem>-restored/ 目录
  //   stem     用于生成目录内的文件名
  let dirStem = null;

  if (suffix === 'restored') {
    const parent = path.basename(base);
    if (parent.endsWith('-redacted')) {
      base = path.dirname(base);
      dirStem = parent.slice(0, -'-redacted'.length);
    } else if (stem.endsWith('-redacted')) {
      stem = stem.slice(0, -'-redacted'.length);
    }
  }

  if (m === 'outdir' && outDir) {
    // 批量时保留相对目录结构，避免同名文件互相覆盖
    const rel = baseDir ? path.relative(baseDir, path.dirname(file)) : '';
    const dir = rel && rel !== '.' ? path.join(outDir, rel) : outDir;
    return path.join(dir, `${stem}-${suffix}${ext}`);
  }
  if (outDir) {
    const rel = baseDir ? path.relative(baseDir, path.dirname(file)) : '';
    const dir = rel && rel !== '.' ? path.join(outDir, rel) : outDir;
    return path.join(dir, `${stem}-${suffix}${ext}`);
  }
  // sibling：<dirStem 或 stem>-<suffix>/<stem><ext>
  // 两者可能不同：输入 a-redacted/a.txt → a-restored/a.txt
  //              输入 z-redacted.txt    → z-restored/z.txt
  const dirName = `${dirStem ?? stem}-${suffix}`;
  return path.join(base, dirName, `${stem}${ext}`);
}

/**
 * 映射 CSV 路径（与脱敏产物同目录同前缀）。
 * @param {string} outPath
 * @returns {string}
 */
export function mappingPathFor(outPath) {
  return `${outPath}.mapping.csv`;
}

/**
 * 写映射 CSV。列为 idx,ptype,placeholder,original，UTF-8 带 BOM（Excel 友好）。
 * @param {string} outPath 脱敏产物路径
 * @param {Array<{placeholder: string, original: string}>} rows
 * @returns {string|null} 映射文件路径；无行时返回 null
 */
export function writeMappingCsv(outPath, rows) {
  if (!rows.length) return null;
  const p = mappingPathFor(outPath);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const esc = (s) => (/[",\r\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
  const body = ['idx,ptype,placeholder,original']
    .concat(rows.map((r, i) => [i, placeholderType(r.placeholder), esc(r.placeholder), esc(r.original)].join(',')))
    .join('\r\n');
  fs.writeFileSync(p, `﻿${body}\r\n`, 'utf8');
  return p;
}

/**
 * 解析一行 CSV（支持双引号与内部转义）。
 * @param {string} line
 * @returns {string[]}
 */
function parseCsvLine(line) {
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
 * 读映射 CSV，返回 placeholder -> original。
 * @param {string} csvPath
 * @returns {Map<string, string>}
 */
export function readMappingCsv(csvPath) {
  const raw = fs.readFileSync(csvPath, 'utf8').replace(/^﻿/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const map = new Map();
  for (const line of lines.slice(1)) {
    const [, , ph, orig] = parseCsvLine(line);
    if (ph) map.set(ph, orig ?? '');
  }
  return map;
}

/**
 * 在脱敏产物附近找映射文件。
 * @param {string} file 脱敏产物路径
 * @returns {string|null}
 */
export function findMappingFor(file) {
  const candidates = [
    `${file}.mapping.csv`,
    // 兼容把映射放在父目录的情况
    path.join(path.dirname(file), '..', `${path.basename(path.dirname(file))}.mapping.csv`),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/**
 * 用映射还原文本。
 * @param {string} text
 * @param {Map<string, string>} map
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
 * 掩码化敏感值，用于安全预览（完整 PII 不上屏）。
 * @param {string} value
 * @param {string} type
 * @returns {string}
 */
export function maskForPreview(value, type) {
  const s = String(value);
  if (type === 'EMAIL_ADDRESS') {
    const [local, domain] = s.split('@');
    if (domain) return `${local.slice(0, 1)}***@${domain}`;
  }
  if (s.length <= 4) return `${s.slice(0, 1)}${'*'.repeat(Math.max(1, s.length - 1))}`;
  return `${s.slice(0, 2)}${'*'.repeat(Math.max(1, s.length - 4))}${s.slice(-2)}`;
}