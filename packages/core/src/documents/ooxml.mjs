// OOXML 文档层：docx / xlsx / pptx。
//
// 三者本质都是 zip + XML，因此统一用 fflate 解包、定位文本节点、原位替换、压回。
// 原位替换的好处：保留原文件的全部格式、样式、批注、页眉页脚——
// 这比 python-docx 的"重写段落"回写方式更强。
//
// 关键难点是 docx 的 run 拆分：Word 会按格式把一段文字切成多个 <w:r>，
// 例如把"张伟"拆成 <w:r>张</w:r><w:r>伟</w:r>（中间切换了字体或语言标记）。
// 直接逐 run 做正则匹配会漏检，所以必须先按段落做"跨 run 拼接 → 匹配 → 回填"。

import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';

const DECODER = new TextDecoder('utf-8');
const ENCODER = new TextEncoder();

/** 解包 zip 为 { 条目名: 原始字节 } */
function readZip(filePath) {
  const buf = fs.readFileSync(filePath);
  return unzipSync(new Uint8Array(buf));
}

/** 重新压包。fflate 默认 deflate，与 Office 生成的压缩方式一致。 */
function writeZip(entries, outPath) {
  const zipped = zipSync(entries, { level: 6 });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, zipped);
}

/** 取出某个 zip 条目并解码为字符串；不存在时返回 null。 */
function readEntryText(entries, name) {
  const raw = entries[name];
  return raw === undefined ? null : DECODER.decode(raw);
}

/** 把字符串写回 zip 条目（保持其它条目不变）。 */
function setEntryText(entries, name, text) {
  entries[name] = ENCODER.encode(text);
}

// ── docx ────────────────────────────────────────────────────────────────────

// docx 的正文、页眉、页脚、脚注、批注都可能有 PII，全部纳入。
const DOCX_TEXT_PARTS = [
  /^word\/document\.xml$/,
  /^word\/header\d+\.xml$/,
  /^word\/footer\d+\.xml$/,
  /^word\/footnotes\.xml$/,
  /^word\/endnotes\.xml$/,
  /^word\/comments\.xml$/,
];

/** 判断某 zip 条目是否为需要处理的 docx 文本部件 */
function isDocxTextPart(name) {
  return DOCX_TEXT_PARTS.some((re) => re.test(name));
}

// 段落：<w:p ...>...</w:p>（非贪婪，允许嵌套不了的情况——段落不嵌套）
const W_PARA = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
// run 内的文本节点：<w:t ...>文字</w:t>
const W_T = /<w:t\b([^>]*)>([\s\S]*?)<\/w:t>/g;

/** XML 文本反转义（只处理 w:t 里可能出现的实体） */
function unescapeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** XML 文本转义（回写时必须转义，否则会破坏文档结构） */
function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 把一个 docx 文本部件拆成段落级单元。
 *
 * 每个段落的所有 <w:t> 拼成一个逻辑文本（跨 run 拼接），但对外暴露的
 * 单元键仍按段落编号，避免调用方感知 run 拆分的存在。
 *
 * @param {string} xml
 * @param {string} partPrefix  用于构造单元键，如 'doc' / 'header1'
 * @returns {{ units: Array<{key: string, text: string}>, apply: (map: Map<string,string>) => string }}
 */
function collectDocxParagraphs(xml, partPrefix) {
  const units = [];
  const spans = []; // 记录每个段落的 run 结构，供回填

  W_PARA.lastIndex = 0;
  let pm;
  let paraIdx = 0;
  while ((pm = W_PARA.exec(xml)) !== null) {
    const fullPara = pm[0];
    const paraBody = pm[1];
    const runs = [];
    W_T.lastIndex = 0;
    let tm;
    while ((tm = W_T.exec(paraBody)) !== null) {
      runs.push({ attrs: tm[1], text: unescapeXml(tm[2]) });
    }
    if (!runs.length) { paraIdx++; continue; }

    const joined = runs.map((r) => r.text).join('');
    if (joined.trim()) {
      units.push({ key: `${partPrefix}:para:${paraIdx}`, text: joined });
      spans.push({
        paraIdx,
        paraStart: pm.index,
        paraLen: fullPara.length,
        fullPara,
        // <w:p ...> 开标签原样保留（含段落属性、样式引用）
        openTag: fullPara.slice(0, fullPara.indexOf('>') + 1),
        runs,
      });
    }
    paraIdx++;
  }

  // 回填：按段落替换，从后往前避免 offset 漂移
  const apply = (map) => {
    let out = xml;
    for (let i = spans.length - 1; i >= 0; i--) {
      const span = spans[i];
      const repl = map.get(`${partPrefix}:para:${span.paraIdx}`);
      if (repl === undefined) continue;

      // 首个 run 承载全部新文本，其余 run 的 w:t 置空。
      // 保留每个 run 自己的属性（字体/语言等），只清空其文本内容。
      let runIdx = 0;
      const newPara = span.fullPara.replace(W_T, (whole, attrs) => {
        const content = runIdx === 0 ? escapeXml(repl) : '';
        runIdx++;
        return `<w:t${attrs}>${content}</w:t>`;
      });

      out = out.slice(0, span.paraStart) + newPara + out.slice(span.paraStart + span.paraLen);
    }
    return out;
  };

  return { units, apply };
}

function extractDocx(filePath) {
  const entries = readZip(filePath);
  const units = [];
  const appliers = [];
  for (const name of Object.keys(entries)) {
    if (!isDocxTextPart(name)) continue;
    const xml = DECODER.decode(entries[name]);
    const prefix = name === 'word/document.xml' ? 'doc' : name.replace(/^word\//, '').replace(/\.xml$/, '');
    const { units: u, apply } = collectDocxParagraphs(xml, prefix);
    units.push(...u);
    appliers.push({ name, apply });
  }
  return { units, entries, appliers };
}

function writeDocx(srcPath, outPath, unitMap) {
  const { entries, appliers } = extractDocx(srcPath);
  const touched = appliers.length > 0 && unitMap.size > 0;
  if (touched) {
    for (const { name, apply } of appliers) {
      const xml = DECODER.decode(entries[name]);
      setEntryText(entries, name, apply(unitMap));
    }
  }
  writeZip(entries, outPath);
}

// ── xlsx / pptx ─────────────────────────────────────────────────────────────

/** xlsx 的共享字符串表 + 各 sheet */
function extractXlsx(filePath) {
  const entries = readZip(filePath);
  const units = [];
  const shared = readEntryText(entries, 'xl/sharedStrings.xml');
  if (shared) {
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m; let i = 0;
    while ((m = re.exec(shared)) !== null) {
      const text = unescapeXml((m[1].match(/<t\b[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '');
      if (text.trim()) units.push({ key: `xlsx:shared:${i}`, text });
      i++;
    }
  }
  return { entries, units };
}

/**
 * 回写 xlsx：只改 xl/sharedStrings.xml 的对应 <si> 条目。
 *
 * 注意 xlsx 的两种字符串存储：
 *   1. 共享字符串（t="s"）→ 值在 sharedStrings.xml，本函数处理这一类
 *   2. 内联字符串（t="inlineStr"）→ 值直接写在 sheet 里，本期不处理
 * 公式单元格（<f>）一律跳过，避免破坏计算链。
 */
function writeXlsx(srcPath, outPath, unitMap) {
  const entries = readZip(srcPath);
  const shared = readEntryText(entries, 'xl/sharedStrings.xml');
  if (shared && unitMap.size) {
    let i = 0;
    const next = shared.replace(/<si\b[^>]*>([\s\S]*?)<\/si>/g, (whole, inner) => {
      const repl = unitMap.get(`xlsx:shared:${i}`);
      i++;
      if (repl === undefined) return whole;
      // 保留 <si> 开标签，替换其内部唯一的 <t> 文本
      return whole.replace(/<t\b([^>]*)>([\s\S]*?)<\/t>/, (_w, attrs) => `<t${attrs}>${escapeXml(repl)}</t>`);
    });
    setEntryText(entries, 'xl/sharedStrings.xml', next);
  }
  writeZip(entries, outPath);
}

/** pptx 的每张幻灯片的每个形状段落 */
function extractPptx(filePath) {
  const entries = readZip(filePath);
  const units = [];
  for (const name of Object.keys(entries)) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    const xml = DECODER.decode(entries[name]);
    const slideNo = (name.match(/slide(\d+)\.xml/) || [])[1];
    const re = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let m; let p = 0;
    while ((m = re.exec(xml)) !== null) {
      const text = unescapeXml((m[1].match(/<a:t>([\s\S]*?)<\/a:t>/) || [])[1] || '');
      if (text.trim()) units.push({ key: `pptx:slide:${slideNo}:p:${p}`, text });
      p++;
    }
  }
  return { entries, units };
}

/** 回写 pptx：按 slide 内的段落序号替换 <a:t> 文本。 */
function writePptx(srcPath, outPath, unitMap) {
  const entries = readZip(srcPath);
  for (const name of Object.keys(entries)) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    const slideNo = (name.match(/slide(\d+)\.xml/) || [])[1];
    const xml = DECODER.decode(entries[name]);
    let p = 0;
    const next = xml.replace(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g, (whole) => {
      const repl = unitMap.get(`pptx:slide:${slideNo}:p:${p}`);
      p++;
      if (repl === undefined) return whole;
      return whole.replace(/<a:t>([\s\S]*?)<\/a:t>/, () => `<a:t>${escapeXml(repl)}</a:t>`);
    });
    setEntryText(entries, name, next);
  }
  writeZip(entries, outPath);
}

export {
  extractDocx, writeDocx, extractXlsx, writeXlsx, extractPptx, writePptx,
  readZip, writeZip, readEntryText, setEntryText, unescapeXml, escapeXml,
};