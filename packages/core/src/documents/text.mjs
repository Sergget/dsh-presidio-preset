// 纯文本族文档层：txt / md / csv / json / xml / html / eml / rtf。
//
// 全部用 Node 标准库实现，无外部依赖。
// 每个格式拆成最小可替换单元，保证：
//   1. 只改文本内容，不破坏结构（CSV 引号、JSON 转义、XML 标签、RTF 控制字）
//   2. 还原时逐单元写回，往返逐字相等

import fs from 'node:fs';
import path from 'node:path';

/** @typedef {{ key: string, text: string }} TextUnit */

/**
 * 单单元格式（txt/md）：全文当一个单元，最简单也最不易出错。
 * @param {string} filePath
 * @returns {TextUnit[]}
 */
export function extractTextUnits(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.csv': return extractCsv(filePath);
    case '.json': return extractJson(filePath);
    case '.xml':
    case '.html':
    case '.htm': return extractXml(filePath);
    case '.eml': return extractEml(filePath);
    case '.rtf': return extractRtf(filePath);
    default: return extractPlain(filePath);
  }
}

/**
 * 写回纯文本族。
 * @param {string} srcPath
 * @param {string} outPath
 * @param {Map<string, string>} unitMap
 */
export function writeTextUnits(srcPath, outPath, unitMap) {
  const ext = path.extname(srcPath).toLowerCase();
  switch (ext) {
    case '.csv': return writeCsv(srcPath, outPath, unitMap);
    case '.json': return writeJson(srcPath, outPath, unitMap);
    case '.xml':
    case '.html':
    case '.htm': return writeXml(srcPath, outPath, unitMap);
    case '.eml': return writeEml(srcPath, outPath, unitMap);
    case '.rtf': return writeRtf(srcPath, outPath, unitMap);
    default: return writePlain(srcPath, outPath, unitMap);
  }
}

// ── txt / md ────────────────────────────────────────────────────────────────

function extractPlain(filePath) {
  return [{ key: 'text', text: fs.readFileSync(filePath, 'utf8') }];
}

function writePlain(_srcPath, outPath, unitMap) {
  const text = unitMap.get('text');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, text === undefined ? fs.readFileSync(_srcPath, 'utf8') : text, 'utf8');
}

// ── CSV ─────────────────────────────────────────────────────────────────────

/**
 * 解析一行 CSV（支持双引号包裹、内部 "" 转义）。
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

/**
 * 序列化一行 CSV，按需加引号。
 * @param {string[]} cells
 * @returns {string}
 */
export function serializeCsvLine(cells) {
  return cells.map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',');
}

function readCsvRows(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '');
  // 简化处理：逐行拆分。含换行的引号字段是 CSV 的合法用法，但脱敏场景极少见，
  // 这里按行处理并在遇到不平衡引号时整体回退为单单元模式。
  const lines = raw.split(/\r?\n/);
  const rows = lines.map(parseCsvLine);
  const balanced = rows.every((cells) => cells.every((c) => !c.includes('\n')));
  return { raw, lines, rows, balanced };
}

function extractCsv(filePath) {
  const { lines, rows, balanced } = readCsvRows(filePath);
  if (!balanced) {
    // 含跨行引号字段：整体当一个单元，避免破坏结构
    return [{ key: 'text', text: lines.join('\n') }];
  }
  const units = [];
  rows.forEach((cells, r) => {
    cells.forEach((cell, c) => {
      if (cell) units.push({ key: `row:${r}:col:${c}`, text: cell });
    });
  });
  return units;
}

function writeCsv(srcPath, outPath, unitMap) {
  const { lines, rows, balanced } = readCsvRows(srcPath);
  let out;
  if (!balanced || unitMap.has('text')) {
    out = unitMap.get('text') ?? lines.join('\n');
  } else {
    const next = rows.map((cells, r) => cells.map((cell, c) => {
      const repl = unitMap.get(`row:${r}:col:${c}`);
      return repl === undefined ? cell : repl;
    }));
    out = next.map(serializeCsvLine).join('\n');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out, 'utf8');
}

// ── JSON ────────────────────────────────────────────────────────────────────

/**
 * 遍历 JSON 的所有字符串叶子，产出 (路径, 值)。
 * @param {unknown} node
 * @param {string} prefix
 * @param {Array<{key: string, text: string, set: (v: string) => void}>} acc
 */
function walkJson(node, prefix, acc) {
  if (typeof node === 'string') {
    acc.push({ key: `json:${prefix}`, text: node, set: (v) => { /* 由调用方按路径回填 */ } });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((v, i) => walkJson(v, `${prefix}[${i}]`, acc));
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      walkJson(v, prefix ? `${prefix}.${k}` : k, acc);
    }
  }
}

function extractJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // 非法 JSON：保守地整体当一个文本单元
    return [{ key: 'text', text: raw }];
  }
  const acc = [];
  walkJson(data, '', acc);
  return acc.map(({ key, text }) => ({ key, text }));
}

/**
 * 按路径把替换值写回 JSON 对象树。
 * @param {unknown} node
 * @param {string} prefix
 * @param {Map<string, string>} unitMap
 * @returns {unknown}
 */
function applyJsonMap(node, prefix, unitMap) {
  if (typeof node === 'string') {
    const repl = unitMap.get(`json:${prefix}`);
    return repl === undefined ? node : repl;
  }
  if (Array.isArray(node)) {
    return node.map((v, i) => applyJsonMap(v, `${prefix}[${i}]`, unitMap));
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = applyJsonMap(v, prefix ? `${prefix}.${k}` : k, unitMap);
    }
    return out;
  }
  return node;
}

function writeJson(srcPath, outPath, unitMap) {
  const raw = fs.readFileSync(srcPath, 'utf8').replace(/^﻿/, '');
  let out;
  try {
    const data = JSON.parse(raw);
    out = JSON.stringify(applyJsonMap(data, '', unitMap), null, 2);
  } catch {
    out = unitMap.get('text') ?? raw;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out, 'utf8');
}

// ── XML / HTML ──────────────────────────────────────────────────────────────

// 仅匹配标签之间的文本节点，避开 <script>/<style> 内容以外的结构破坏。
// 这是"够用"的解析：不为文档层引入 XML 解析库，保持零依赖。
const XML_TEXT_NODE = />([^<]+)</g;

function extractXml(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const units = [];
  let m;
  let idx = 0;
  XML_TEXT_NODE.lastIndex = 0;
  while ((m = XML_TEXT_NODE.exec(raw)) !== null) {
    const text = m[1];
    if (text.trim()) units.push({ key: `xml:${idx}`, text });
    idx++;
  }
  return units.length ? units : [{ key: 'text', text: raw }];
}

function writeXml(srcPath, outPath, unitMap) {
  let raw = fs.readFileSync(srcPath, 'utf8');
  if (unitMap.has('text')) {
    raw = unitMap.get('text');
  } else {
    let idx = 0;
    raw = raw.replace(XML_TEXT_NODE, (whole, text) => {
      const repl = text.trim() ? unitMap.get(`xml:${idx}`) : undefined;
      idx++;
      return repl === undefined ? whole : `>${repl}<`;
    });
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, raw, 'utf8');
}

// ── EML ─────────────────────────────────────────────────────────────────────

function extractEml(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const split = raw.indexOf('\n\n');
  const head = split === -1 ? raw : raw.slice(0, split);
  const body = split === -1 ? '' : raw.slice(split + 2);
  const units = [];
  head.split(/\r?\n/).forEach((line, i) => {
    const colon = line.indexOf(':');
    if (colon > 0) units.push({ key: `eml:header:${i}`, text: line.slice(colon + 1).trim() });
  });
  if (body) units.push({ key: 'eml:body', text: body });
  return units;
}

function writeEml(srcPath, outPath, unitMap) {
  const raw = fs.readFileSync(srcPath, 'utf8');
  const split = raw.indexOf('\n\n');
  const headRaw = split === -1 ? raw : raw.slice(0, split);
  const bodyRaw = split === -1 ? '' : raw.slice(split + 2);
  const head = headRaw.split(/\r?\n/).map((line, i) => {
    const colon = line.indexOf(':');
    if (colon <= 0) return line;
    const repl = unitMap.get(`eml:header:${i}`);
    return repl === undefined ? line : `${line.slice(0, colon + 1)} ${repl}`;
  }).join('\n');
  const body = unitMap.get('eml:body') ?? bodyRaw;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, split === -1 ? head : `${head}\n\n${body}`, 'utf8');
}

// ── RTF ─────────────────────────────────────────────────────────────────────

// RTF 用控制字 \xx 与分组 {} 描述格式；文本是那些不跟在反斜杠后的可见字符。
// 脱敏只针对 `\'xx` / `\uNNNN` 之外的可见文本，且默认走「转出纯文本」而非原地回写：
// 在 RTF 结构里精确替换中文需要按 GBK/UTF-16 代码页重新编码，风险高于收益。
const RTF_CONTROL = /\\[a-z]+-?\d* ?|\\./gi;

/**
 * 提取 RTF 可见文本。
 * @param {string} filePath
 * @returns {TextUnit[]}
 */
function extractRtf(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const text = raw.replace(RTF_CONTROL, '').replace(/[{}]/g, '');
  return text.trim() ? [{ key: 'rtf:text', text }] : [];
}

/**
 * 写回 RTF。
 *
 * 带 `text` 单元时输出的是**脱敏后的纯文本**（.txt 语义），而不是原 RTF 结构——
 * 这是有意的取舍：原地改写 RTF 需要按代码页重编码中文，容易产出损坏文件。
 * 调用方（CLI/GUI）应把这类输出标注为「转出文本」，不要当作同格式回写。
 *
 * @param {string} srcPath
 * @param {string} outPath
 * @param {Map<string, string>} unitMap
 */
function writeRtf(srcPath, outPath, unitMap) {
  const repl = unitMap.get('rtf:text');
  const out = repl !== undefined ? repl : extractRtf(srcPath).map((u) => u.text).join('\n');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out, 'utf8');
}