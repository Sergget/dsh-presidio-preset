// 输出路径与展示工具的公共函数。
//
// 映射相关（写/读/查找/合并）已拆到 mapping.mjs —— 那里支持「项目级映射库」，
// 因为脱敏产物经大模型处理后路径会变，按文件位置找映射不可靠。
// 这里仅保留导出转发，保持既有 import 路径可用。

import fs from 'node:fs';
import path from 'node:path';
import {
  PH_RE, placeholderType, parseCsvLine, parseCsvRecords, serializeMapping, parseMapping,
  writeMappingCsv, readMappingCsv, writeMappingSet, uniqueBatchName, collectMappingsInDir,
  resolveMapping, findMappingFor, restoreWithMap, inspectPlaceholders, findNearPlaceholders, mappingPathFor,
} from './mapping.mjs';

export {
  PH_RE, placeholderType, parseCsvLine, parseCsvRecords, serializeMapping, parseMapping,
  writeMappingCsv, readMappingCsv, writeMappingSet, uniqueBatchName, collectMappingsInDir,
  resolveMapping, findMappingFor, restoreWithMap, inspectPlaceholders, findNearPlaceholders, mappingPathFor,
};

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