#!/usr/bin/env node
// @dsh-pii/cli —— 命令行脱敏/还原
//
// 用法：
//   pii redact <file|dir>...  [-o DIR] [--whitelist F] [--rules F] [--report J]
//   pii restore <file|dir>... [-o DIR]
//   pii scan <file|dir>...    [--report J]
//
// 退出码：0 全成功 / 1 有失败项 / 2 用法错误 / 3 格式不支持
//
// 平台：本期仅 Windows 验证。路径全程用 node:path，不依赖 shell 特性，
// 以便将来补 Linux 时只需加测试与分发配置。

import fs from 'node:fs';
import path from 'node:path';
import { Engine } from '@dsh-pii/core';
import { extractUnits, writeUnits, READ_ONLY_NOTES } from '@dsh-pii/core/documents';

const EXIT = { OK: 0, FAIL: 1, USAGE: 2, UNSUPPORTED: 3 };

const USAGE_TEXT = `用法:
  pii redact  <文件|目录>... [-o 输出目录] [--whitelist 文件] [--rules 文件] [--report JSON]
  pii restore <文件|目录>... [-o 输出目录] [--report JSON]
  pii scan    <文件|目录>... [--report JSON]      只检测不落盘

说明:
  - redact 输出到源文件旁 <名>-redacted/，restore 输出到 <名>-restored/
  - 映射默认只在内存中；用 --mapping-csv 显式导出才落盘（含明文，慎用）
  - 只读格式（.pdf/.doc/.xls）只做检测，不写回原格式
`;

/**
 * 解析命令行参数。
 * @param {string[]} argv
 * @returns {{cmd: string, inputs: string[], opts: object}}
 */
function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { outDir: null, whitelist: null, rules: null, report: null, mappingCsv: false };
  const inputs = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-o' || a === '--out') { opts.outDir = rest[++i]; }
    else if (a === '--whitelist') { opts.whitelist = rest[++i]; }
    else if (a === '--rules') { opts.rules = rest[++i]; }
    else if (a === '--report') { opts.report = rest[++i]; }
    else if (a === '--mapping-csv') { opts.mappingCsv = true; }
    else if (a === '-h' || a === '--help') { opts.help = true; }
    else if (a.startsWith('-')) { throw new Error(`未知选项: ${a}`); }
    else inputs.push(a);
  }
  return { cmd, inputs, opts };
}

/**
 * 递归展开目录为文件列表。只收已知扩展名，跳过输出目录。
 * @param {string[]} inputs
 * @returns {string[]}
 */
function expandInputs(inputs) {
  const out = [];
  const SUPPORTED = new Set(['.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm',
    '.eml', '.rtf', '.docx', '.xlsx', '.pptx', '.pdf', '.doc', '.xls']);
  const walk = (p) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) {
        // 跳过本工具自己的输出目录，避免把产物再处理一遍
        if (/(^|-)(redacted|restored)$/.test(name)) continue;
        walk(path.join(p, name));
      }
      return;
    }
    if (SUPPORTED.has(path.extname(p).toLowerCase())) out.push(p);
  };
  for (const i of inputs) {
    if (!fs.existsSync(i)) throw new Error(`输入不存在: ${i}`);
    walk(i);
  }
  return out;
}

/**
 * 由输入文件与输出根推导输出路径。
 * @param {string} file
 * @param {string} baseDir 输入时的基准目录，用于保留相对结构
 * @param {string|null} outDir
 * @param {string} suffix  'redacted' | 'restored'
 * @returns {string}
 */
function outputPathFor(file, baseDir, outDir, suffix) {
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  if (outDir) {
    const rel = path.relative(baseDir, path.dirname(file));
    return path.join(outDir, rel === '' ? '.' : rel, `${stem}-${suffix}${ext}`);
  }
  // 默认布局：源文件旁 <名>-<suffix>/<原文件名>（保持文件名与扩展名不变）
  return path.join(path.dirname(file), `${stem}-${suffix}`, path.basename(file));
}

/**
 * 构造引擎；只传显式配置，避免隐式读 preset。
 * @param {object} opts
 * @returns {Engine}
 */
function makeEngine(opts) {
  const cfg = { dbPath: ':memory:' };
  if (opts.whitelist) {
    cfg.whitelist = fs.readFileSync(opts.whitelist, 'utf8')
      .replace(/^﻿/, '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
  }
  if (opts.rules) cfg.customRules = opts.rules;
  return new Engine(cfg);
}

/**
 * 映射文件的读写。
 *
 * redact 与 restore 是两个独立进程，内存映射不跨进程保留，
 * 因此「还原」必须依赖落盘的映射文件。格式与 Python 时代一致：CSV，
 * 列为 idx,ptype,placeholder,original，UTF-8 带 BOM（Excel 可直接打开）。
 *
 * 安全提示：该文件含**明文原文**，等同于钥匙，必须与脱敏产物分开保管。
 */
function mappingPathFor(outPath) {
  return `${outPath}.mapping.csv`;
}

/**
 * 写映射 CSV。
 * @param {string} outPath 脱敏产物路径（映射写在它旁边）
 * @param {Array<{idx:number, ptype:string, placeholder:string, original:string}>} rows
 */
function writeMappingCsv(outPath, rows) {
  if (!rows.length) return null;
  const p = mappingPathFor(outPath);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const esc = (s) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const body = ['idx,ptype,placeholder,original']
    .concat(rows.map((r) => [r.idx, r.ptype, esc(r.placeholder), esc(r.original)].join(',')))
    .join('\r\n');
  // BOM 让 Excel 正确识别 UTF-8
  fs.writeFileSync(p, `﻿${body}\r\n`, 'utf8');
  return p;
}

/**
 * 读映射 CSV，返回 placeholder -> original 的映射表。
 * @param {string} csvPath
 * @returns {Map<string,string>}
 */
function readMappingCsv(csvPath) {
  const raw = fs.readFileSync(csvPath, 'utf8').replace(/^﻿/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return new Map();
  const parseLine = (line) => {
    const cells = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    return cells;
  };
  // 跳过表头
  const map = new Map();
  for (const line of lines.slice(1)) {
    const [, , placeholder, original] = parseLine(line);
    if (placeholder) map.set(placeholder, original ?? '');
  }
  return map;
}

/**
 * 用映射表还原文本（占位符 -> 原文）。
 * @param {string} text
 * @param {Map<string,string>} map
 * @returns {{text: string, n: number}}
 */
function restoreWithMap(text, map) {
  let n = 0;
  const out = text.replace(/⟦PII:[A-Z_]+:\d+⟧/g, (ph) => {
    const orig = map.get(ph);
    if (orig === undefined) return ph;
    n++;
    return orig;
  });
  return { text: out, n };
}

/**
 * 处理单个文件。
 * @returns {Promise<object>} 单文件结果
 */
async function processFile(file, mode, engine, sid, opts, baseDir) {
  const res = { file, mode, ok: false, units: 0, replaced: 0, restored: 0, entities: {}, note: null, error: null };
  try {
    const { units, writable, note } = await extractUnits(file);
    res.units = units.length;
    res.note = note;
    if (note) res.readOnly = true;

    if (mode === 'scan' || !writable) {
      // scan，或只读格式：只统计命中，不落盘
      for (const u of units) {
        const rd = engine.redact(u.text, sid, file);
        res.replaced += rd.n_replaced;
        for (const [k, v] of Object.entries(rd.entity_counts)) res.entities[k] = (res.entities[k] || 0) + v;
      }
      res.ok = true;
      return res;
    }

    // redact / restore
    const unitMap = new Map();
    // 全局占位符序号：同一文件内跨单元递增，避免两个单元都从 0001 开始
    const counters = {};
    const mappingRows = [];

    if (mode === 'redact') {
      for (const u of units) {
        const rd = engine.redact(u.text, sid, file, counters);
        if (rd.n_replaced) {
          unitMap.set(u.key, rd.text);
          res.replaced += rd.n_replaced;
          for (const [k, v] of Object.entries(rd.entity_counts)) res.entities[k] = (res.entities[k] || 0) + v;
          for (const [ph, orig] of Object.entries(rd.restored || {})) {
            mappingRows.push({ placeholder: ph, original: orig });
          }
        }
      }
    } else {
      // restore 依赖落盘映射：同目录找 <文件名>.mapping.csv
      const csvCandidates = [
        `${file}.mapping.csv`,
        path.join(path.dirname(file), '..', `${path.basename(path.dirname(path.dirname(file)))}.mapping.csv`),
      ];
      const csv = csvCandidates.find((p) => fs.existsSync(p));
      if (!csv) throw new Error(`未找到映射文件 ${mappingPathFor(file)}，无法还原`);
      const map = readMappingCsv(csv);
      for (const u of units) {
        const { text, n } = restoreWithMap(u.text, map);
        if (n) { unitMap.set(u.key, text); res.restored += n; }
      }
      res.mappingUsed = csv;
    }

    // 输出目录用过去分词（-redacted / -restored），而不是命令名。
    const suffix = mode === 'redact' ? 'redacted' : 'restored';
    // restore 的输入常是 a-redacted/a.txt：输出应落在 a-redacted/a-restored/a.txt，
    // 去掉文件名里的 -redacted 后缀，避免出现 a-redacted-restored.txt。
    let srcForName = file;
    if (mode === 'restore') {
      const parent = path.basename(path.dirname(file));
      if (parent.endsWith('-redacted')) {
        srcForName = path.join(path.dirname(path.dirname(file)), path.basename(file));
      } else {
        const stem = path.basename(file, path.extname(file));
        if (stem.endsWith('-redacted')) {
          srcForName = path.join(path.dirname(file), `${stem.slice(0, -'-redacted'.length)}${path.extname(file)}`);
        }
      }
    }
    const outPath = outputPathFor(srcForName, baseDir, opts.outDir, suffix);
    await writeUnits(file, outPath, unitMap);
    res.output = outPath;

    // 脱敏产物落盘映射：restore 靠它跨进程还原。
    // 映射默认写在与产物同目录（与 Python 时代 <out>.mapping.csv 一致）。
    if (mode === 'redact' && mappingRows.length) {
      res.mappingFile = writeMappingCsv(outPath, mappingRows.map((r, i) => {
        const [, ptype] = /⟦PII:([A-Z_]+):/.exec(r.placeholder) || [null, 'UNKNOWN'];
        return { idx: i, ptype, placeholder: r.placeholder, original: r.original };
      }));
    }
    res.ok = true;
  } catch (e) {
    res.error = e.message;
  }
  return res;
}

/**
 * 主流程。
 */
async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write(USAGE_TEXT);
    return EXIT.OK;
  }

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`错误: ${e.message}\n`);
    return EXIT.USAGE;
  }
  const { cmd, inputs, opts } = parsed;
  if (!['redact', 'restore', 'scan'].includes(cmd)) {
    process.stderr.write(`未知命令: ${cmd}\n\n${USAGE_TEXT}`);
    return EXIT.USAGE;
  }
  if (!inputs.length) {
    process.stderr.write('错误: 未指定输入文件\n');
    return EXIT.USAGE;
  }

  let files;
  try {
    files = expandInputs(inputs);
  } catch (e) {
    process.stderr.write(`错误: ${e.message}\n`);
    return EXIT.USAGE;
  }
  if (!files.length) {
    process.stderr.write('错误: 没有找到可处理的文件\n');
    return EXIT.UNSUPPORTED;
  }

  const engine = makeEngine(opts);
  const sid = engine.registry.createSession();
  const baseDir = inputs.length === 1 && fs.statSync(inputs[0]).isDirectory()
    ? inputs[0] : process.cwd();

  const results = [];
  for (const f of files) {
    const r = await processFile(f, cmd, engine, sid, opts, baseDir);
    results.push(r);
    const status = r.ok ? 'OK  ' : 'FAIL';
    const detail = r.error ? ` (${r.error})`
      : r.readOnly ? ` (只读检测，未回写)`
      : r.mode === 'restore' ? ` 还原 ${r.restored} 处`
      : ` 替换 ${r.replaced} 处`;
    process.stdout.write(`[${status}] ${f}${detail}\n`);
  }

  // 汇总
  const failed = results.filter((r) => !r.ok);
  const totalReplaced = results.reduce((s, r) => s + r.replaced, 0);
  const totalRestored = results.reduce((s, r) => s + r.restored, 0);
  process.stdout.write(`\n共 ${results.length} 个文件，成功 ${results.length - failed.length}，失败 ${failed.length}`);
  if (cmd !== 'restore') process.stdout.write(`，累计替换 ${totalReplaced} 处`);
  if (cmd === 'restore') process.stdout.write(`，累计还原 ${totalRestored} 处`);
  process.stdout.write('\n');

  // 映射文件含明文原文，等同钥匙；必须提示用户，避免连同脱敏产物一起外发。
  const withMapping = results.filter((r) => r.mappingFile);
  if (withMapping.length) {
    process.stdout.write(
      '\n⚠ 已生成映射文件（含明文原文，等同还原钥匙）：\n'
      + withMapping.map((r) => `    ${r.mappingFile}`).join('\n')
      + '\n  对外只发脱敏产物，切勿把 .mapping.csv 一起发出去。\n',
    );
  }

  if (opts.report) {
    fs.mkdirSync(path.dirname(path.resolve(opts.report)), { recursive: true });
    fs.writeFileSync(opts.report, JSON.stringify({
      command: cmd, generatedAt: new Date().toISOString(),
      files: results.map((r) => ({ ...r, entities: r.entities })),
      summary: { total: results.length, failed: failed.length, replaced: totalReplaced, restored: totalRestored },
    }, null, 2));
    process.stdout.write(`报告已写入 ${opts.report}\n`);
  }

  if (failed.length) return EXIT.FAIL;
  return EXIT.OK;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => {
    process.stderr.write(`未捕获错误: ${e.stack || e.message}\n`);
    process.exitCode = EXIT.FAIL;
  });