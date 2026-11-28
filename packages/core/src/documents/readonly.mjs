// 只读文档格式：.pdf / .doc / .xls
//
// 这些格式只做「识别与报告」，不回写原格式。理由：
//   - .pdf   ：文本层可提取，但要保持版式回写需完整 PDF 重排，风险远大于收益
//   - .doc   ：Word 97-2003 是 OLE2 复合文档，纯 JS 无可靠写入库
//   - .xls   ：BIFF8 可写入，但唯一可靠的库（SheetJS 新版）只在官方 CDN 分发，
//              当前网络不可达（约 4KB/s）；npm 上的 0.18.5 有两个未修复 high 漏洞。
//              按产品计划 D3 的降级条款，.xls 归入只读。
//
// 与 Python 时代口径一致：master 分支 documents.py 的 READ_ONLY_EXTS 就是这三个。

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
 * 提取 .xls（BIFF5/BIFF8）单元格文本。
 *
 * 由于不引入 SheetJS，这里用一个极简的「字符串字面量扫描」：
 * BIFF 的 SST（共享字符串表）里字符串以可见文本形式存在，可低置信度提取用于检测，
 * 但**不保证完整**（加密/压缩的记录读不到）。
 *
 * 明确标注为低置信度：报告里会写清楚提取方式，避免让用户误以为覆盖完整。
 *
 * @param {string} filePath
 * @returns {Promise<TextUnit[]>}
 */
export async function extractXls(filePath) {
  const buf = fs.readFileSync(filePath);
  // BIFF8 文件以 D0CF11E0（OLE2 复合文档签名）开头
  const isOle2 = buf.length > 8 && buf.readUInt32BE(0) === 0xD0CF11E0;
  if (!isOle2) {
    throw new Error('不是有效的 .xls（OLE2）文件');
  }
  // 从字节流中提取连续的可读文本片段（UTF-16LE 的中文与 ASCII 混合）
  const chunks = [];
  let cur = [];
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = buf.readUInt16LE(i);
    const printable = (code >= 0x20 && code <= 0x7E)
      || (code >= 0x4E00 && code <= 0x9FFF)   // CJK 统一表意文字
      || (code >= 0x3000 && code <= 0x303F)   // CJK 标点
      || (code >= 0xFF00 && code <= 0xFFEF);  // 全角字符
    if (printable) {
      cur.push(String.fromCharCode(code));
    } else if (cur.length >= 4) {
      chunks.push(cur.join(''));
      cur = [];
    } else {
      cur = [];
    }
  }
  if (cur.length >= 4) chunks.push(cur.join(''));
  const text = chunks.join('\n');
  return text.trim() ? [{ key: 'xls:scan', text }] : [];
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
    case '.xls': return extractXls(filePath);
    default: throw new Error(`不是只读格式: ${ext}`);
  }
}

/** 各只读格式的提取置信度说明，供报告展示。 */
export const READ_ONLY_NOTES = {
  '.pdf': '仅文本层；扫描件（图片型 PDF）无法提取，需先 OCR',
  '.doc': '仅正文；页眉页脚/批注/文本框可能读不到',
  '.xls': '低置信度字符串扫描；可能漏检，建议转存为 .xlsx 后再处理',
};