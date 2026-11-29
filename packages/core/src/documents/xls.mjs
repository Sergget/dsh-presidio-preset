// .xls（Excel 97-2003, BIFF8）的文本单元读写。
//
// 与 docx/xlsx/pptx 的原位替换不同，这里用 SheetJS 解析整个工作簿再写回——
// BIFF8 是二进制记录流，无法像 OOXML 那样只改一段 XML 文本节点。
//
// ⚠️ 已知限制（库的固有限制，非本层缺陷）：
//   SheetJS **community 版不写公式**（写公式是 Pro 版功能）。读入时带 f 的单元格，
//   写回后只剩计算结果、公式本身丢失。实测 xlsx 格式同样如此。
//   因此 .xls 回写会**丢失公式**，但单元格值与文本保留完整。
//   这一点必须在 UI/CLI 提示里说明，避免用户把它当无损通道。
//
// 相比之下，.xlsx（OOXML）走原位替换，公式所在 XML 不动，不受此限制——
// 这也是为什么 .xlsx 路线优于 .xls 的原因之一。

import fs from 'node:fs';
import path from 'node:path';

/** @typedef {{ key: string, text: string }} TextUnit */

// SheetJS 的 ESM 版没有绑定 fs，writeFile 会抛 "cannot save file"，
// 因此统一走 write({type:'buffer'}) + 自己写盘。
let xlsxMod = null;
async function loadXlsx() {
  if (!xlsxMod) {
    const m = await import('xlsx');
    xlsxMod = m.default ?? m;
  }
  return xlsxMod;
}

/**
 * 校验文件确实是 OLE2 复合文档（.xls 的容器格式）。
 *
 * 为什么必须显式校验：SheetJS 对任意无法识别的输入会**当成 CSV 解析**并
 * "成功"返回内容（实测把一段纯文本读成 1 行 1 列的表格）。若不拦截，
 * 用户拿错文件时会得到误导性的"已处理"结果。
 *
 * @param {Buffer} buf
 * @returns {boolean}
 */
function isOle2(buf) {
  return buf.length >= 8 && buf.readUInt32BE(0) === 0xD0CF11E0;
}

/**
 * 把工作簿里的所有字符串单元格提取为文本单元。
 *
 * 只取字符串类型的单元格：数字（金额、工号等纯数字标识）由正则识别器在
 * 文本层面无法安全判断，贸然替换会破坏计算，因此不纳入。
 *
 * @param {string} filePath
 * @returns {Promise<TextUnit[]>}
 */
export async function extractXls(filePath) {
  const XLSX = await loadXlsx();
  const buf = fs.readFileSync(filePath);
  if (!isOle2(buf)) {
    throw new Error('不是有效的 .xls（缺少 OLE2 签名）；请确认文件后缀与实际格式一致');
  }
  const wb = XLSX.read(buf, { type: 'buffer', cellText: false, cellFormula: true });
  const units = [];

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    for (const [addr, cell] of Object.entries(ws)) {
      // 跳过非单元格的元数据键（!ref / !merges 等）
      if (addr.startsWith('!')) continue;
      // 只处理字符串单元格；公式单元格原样保留，避免破坏计算链
      if (!cell || cell.t !== 's' || typeof cell.v !== 'string') continue;
      if (!cell.v.trim()) continue;
      units.push({ key: `xls:${sheetName}:${addr}`, text: cell.v });
    }
  }
  return units;
}

/**
 * 按 unitMap 回写 .xls。
 *
 * @param {string} srcPath
 * @param {string} outPath
 * @param {Map<string, string>} unitMap
 */
export async function writeXls(srcPath, outPath, unitMap) {
  const XLSX = await loadXlsx();
  const buf = fs.readFileSync(srcPath);
  const wb = XLSX.read(buf, { type: 'buffer', cellText: false, cellFormula: true });

  let changed = 0;
  for (const [key, text] of unitMap) {
    const m = /^xls:(.+):([A-Z]+\d+)$/.exec(key);
    if (!m) continue;
    const [, sheetName, addr] = m;
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws[addr]) continue;
    ws[addr] = { ...ws[addr], t: 's', v: text };
    changed++;
  }

  const out = XLSX.write(wb, { bookType: 'biff8', type: 'buffer' });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out);
  return changed;
}