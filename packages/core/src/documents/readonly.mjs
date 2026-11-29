// 只读文档格式：.pdf / .doc
//
// 这两种格式只做「识别与报告」，不回写原格式。理由：
//   - .pdf   ：文本层可提取，但要保持版式回写需完整 PDF 重排，风险远大于收益
//   - .doc   ：Word 97-2003 是 OLE2 复合文档，纯 JS 无可靠写入库
//
// `.xls` 曾因 SheetJS CDN 不可达暂列只读；2026-11-29 网络恢复后已改为可读写，
// 实现见 xls.mjs。Python 时代这三个都是只读（master 分支 documents.py 的
// READ_ONLY_EXTS），因此 .xls 回写是相对 Python 版的能力增强。

import fs from 'node:fs';
import path from 'node:path';

/** @typedef {{ key: string, text: string }} TextUnit */

/**
 * 提取 PDF 文本层。
 *
 * 只取文本层——扫描件的图片里没有文本，提取结果为空是正确行为（应提示用户）。
 *
 * @param {string} filePath
 * @returns {Promise<TextUnit[]>}
 */
export async function extractPdf(filePath) {
  // 动态导入：pdfjs-dist 只在真正处理 PDF 时加载，避免拖慢其它格式
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(filePath));
  const task = pdfjs.getDocument({ data, useSystemFonts: true });
  const doc = await task.promise;
  const units = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      // 按页拼接成一段：pdfjs 把文本拆成大量碎片，直接逐 item 脱敏会切断实体
      const text = content.items.map((it) => ('str' in it ? it.str : '')).join('');
      if (text.trim()) units.push({ key: `pdf:page:${p}`, text });
    }
  } finally {
    // destroy 挂在 loadingTask 上，不在 document 对象上（pdfjs 6.x）
    await task.destroy();
  }
  return units;
}

/**
 * 提取 .doc（Word 97-2003）正文。
 *
 * word-extractor 只能读正文文本，读不到页眉页脚/批注——这是纯 JS 方案的已知边界。
 *
 * @param {string} filePath
 * @returns {Promise<TextUnit[]>}
 */
export async function extractDoc(filePath) {
  const WordExtractor = (await import('word-extractor')).default;
  const extractor = new WordExtractor();
  const doc = await extractor.extract(filePath);
  const body = doc.getBody() ?? '';
  const units = [];
  if (body.trim()) units.push({ key: 'doc97:body', text: body });
  // 页眉页脚若可读也一并纳入（不同版本支持度不同，读不到就跳过）
  for (const [key, getter] of [['doc97:headers', 'getHeaders'], ['doc97:footers', 'getFooters']]) {
    try {
      const v = typeof doc[getter] === 'function' ? doc[getter]() : '';
      if (v && String(v).trim()) units.push({ key, text: String(v) });
    } catch { /* 该版本不支持，跳过 */ }
  }
  return units;
}

/**
 * 按扩展名分发只读提取。
 * @param {string} filePath
 * @returns {Promise<TextUnit[]>}
 */
export async function extractReadOnly(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.pdf': return extractPdf(filePath);
    case '.doc': return extractDoc(filePath);
    default: throw new Error(`不是只读格式: ${ext}`);
  }
}

/** 各只读格式的提取置信度说明，供报告展示。 */
export const READ_ONLY_NOTES = {
  '.pdf': '仅文本层；扫描件（图片型 PDF）无法提取，需先 OCR',
  '.doc': '仅正文；页眉页脚/批注/文本框可能读不到',
};