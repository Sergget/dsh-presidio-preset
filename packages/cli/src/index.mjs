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
import {
  outputPathFor, mappingPathFor, writeMappingCsv, readMappingCsv, restoreWithMap, findMappingFor,
} from '@dsh-pii/core/io';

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
      // restore 依赖落盘映射；查找规则由 core 统一
      const csv = findMappingFor(file);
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
    // 输出路径由 core 统一计算（含 restore 的 -redacted 剥离），两端口径一致。
    const outPath = outputPathFor(file, suffix, opts.outDir, baseDir);
    await writeUnits(file, outPath, unitMap);
    res.output = outPath;

    // 脱敏产物落盘映射：restore 靠它跨进程还原。
    // 映射与产物同目录同前缀，格式由 core 统一（含表头、BOM、类型列）。
    if (mode === 'redact' && mappingRows.length) {
      res.mappingFile = writeMappingCsv(outPath, mappingRows);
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