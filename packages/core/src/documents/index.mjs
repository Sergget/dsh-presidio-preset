// 文档层：把各类文档拆成 (unit_key, text) 文本单元，逐个脱敏/还原。
//
// 设计沿用 Python 时代 presidio_pii/documents.py 的 TextUnit 抽象——实践证明可行：
// 同一 session + doc_id 下占位符全局唯一，因此跨单元还原时直接字符串替换即可。
//
// 单元键格式（同一文档内稳定，供真值定位与回填）：
//   text                      纯文本全文
//   row:r:col:c               CSV 单元格
//   json:<path>               JSON 字符串值
//   xml:<path> / xmlattr:<p>  XML 文本节点 / 属性值
//   eml:header:<field> / eml:body
//   rtf:text
//   para:i                    docx 段落
//   table:t:r:c:pN            docx 表格单元格段落
//   header:s:i / footer:s:i   docx 页眉页脚
//   textbox:t:i               docx 文本框
//   slide:i:shape:s:pN        pptx 形状段落
//   sheet:s:r:r:c:c           xlsx 单元格
//   page:p:block:b            pdf 文本块（只读）

/** @typedef {{ key: string, text: string }} TextUnit */

/**
 * @typedef {Object} ExtractResult
 * @property {TextUnit[]} units    文本单元
 * @property {boolean} writable    是否支持回写（pdf/doc/xls 等只读格式为 false）
 * @property {string} format       规范化后的格式标识，如 'docx'
 */

import path from 'node:path';
import { extractTextUnits, writeTextUnits } from './text.mjs';
import {
  extractDocx, writeDocx, extractXlsx, writeXlsx, extractPptx, writePptx,
} from './ooxml.mjs';
import { extractXls, writeXls } from './xls.mjs';
import { extractReadOnly, READ_ONLY_NOTES } from './readonly.mjs';

export { READ_ONLY_NOTES };

// 可回写的纯文本族 → 提取器
const HANDLERS = {
  '.txt': extractTextUnits,
  '.md': extractTextUnits,
  '.csv': extractTextUnits,
  '.json': extractTextUnits,
  '.xml': extractTextUnits,
  '.html': extractTextUnits,
  '.htm': extractTextUnits,
  '.eml': extractTextUnits,
  '.rtf': extractTextUnits,
  // OOXML：zip + XML 原位替换，保留原格式
  '.docx': (p) => extractDocx(p).units,
  '.xlsx': (p) => extractXlsx(p).units,
  '.pptx': (p) => extractPptx(p).units,
  // BIFF8：SheetJS 整簿读写（二进制记录流无法原位替换单点）
  '.xls': extractXls,
};

const WRITERS = {
  '.txt': writeTextUnits,
  '.md': writeTextUnits,
  '.csv': writeTextUnits,
  '.json': writeTextUnits,
  '.xml': writeTextUnits,
  '.html': writeTextUnits,
  '.htm': writeTextUnits,
  '.eml': writeTextUnits,
  '.rtf': writeTextUnits,
  '.docx': writeDocx,
  '.xlsx': writeXlsx,
  '.pptx': writePptx,
  '.xls': writeXls,
};

export const WRITABLE_EXTS = Object.keys(HANDLERS).sort();
export const READ_ONLY_EXTS = ['.pdf', '.doc'];

/**
 * 判断某扩展名能否回写。
 * @param {string} filePath
 * @returns {boolean}
 */
export function isWritable(filePath) {
  return Object.hasOwn(HANDLERS, path.extname(filePath).toLowerCase());
}

/**
 * 提取文档的文本单元。
 * @param {string} filePath
 * @returns {Promise<ExtractResult>}
 * @throws {Error} 格式不支持时抛出，消息里含支持的扩展名清单
 */
export async function extractUnits(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const handler = HANDLERS[ext];
  if (handler) {
    return { units: await handler(filePath), writable: true, format: ext.slice(1), note: null };
  }
  if (READ_ONLY_EXTS.includes(ext)) {
    return {
      units: await extractReadOnly(filePath),
      writable: false,
      format: ext.slice(1),
      note: READ_ONLY_NOTES[ext],
    };
  }
  const supported = [...WRITABLE_EXTS, ...READ_ONLY_EXTS].sort().join(', ');
  throw new Error(`不支持的文档格式 ${ext || '(无扩展名)'}；支持: ${supported}`);
}

/**
 * 回写：把 unitMap 里被替换的单元写进输出文件。
 * @param {string} srcPath   源文件（保留其结构与格式）
 * @param {string} outPath   输出文件
 * @param {Map<string, string>} unitMap  只含被替换的单元
 */
export async function writeUnits(srcPath, outPath, unitMap) {
  const ext = path.extname(srcPath).toLowerCase();
  const writer = WRITERS[ext];
  if (!writer) {
    throw new Error(`格式 ${ext} 不支持回写（只读检测请用 scan）`);
  }
  return writer(srcPath, outPath, unitMap);
}