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
  outputPathFor, maskForPreview,
} from '@dsh-pii/core/io';
import {
  writeMappingCsv, readMappingCsv, restoreWithMap, resolveMapping,
  writeMappingSet, inspectPlaceholders, findNearPlaceholders, MAPPING_DIR_NAME,
  listMappingBatches, pruneMappingBatches,
} from '@dsh-pii/core/mapping';

const EXIT = { OK: 0, FAIL: 1, USAGE: 2, UNSUPPORTED: 3 };

const USAGE_TEXT = `用法:
  pii redact  <文件|目录>... [选项]
  pii restore <文件|目录>... [选项]
  pii scan    <文件|目录>... [选项]      只检测不落盘
  pii mappings list  <目录>... [选项]    列出映射库里的批次
  pii mappings prune <目录>... [选项]    清理旧批次（默认只报告不删）

选项:
  -o, --out <目录>   输出到指定目录（保留相对结构，文件名加 -redacted/-restored）
  --overwrite        直接覆盖原文件（需配合 --force 确认；与 -o 互斥）
  --force            确认执行覆盖写回
  --mapping <文件|目录>  还原时指定映射来源（大模型处理后路径变了就用它）
  --mapping-dir <目录>   脱敏时批次映射库的落点（默认与 -o/输入目录同级）
  --whitelist <文件> 白名单（每行一个词，# 开头为注释）
  --rules <文件>     JSON 正则规则文件
  --report <文件>    处理报告（JSON）
  --encrypt          映射库加密写入（口令见下）
  --passphrase-file <文件>  口令文件（首行即口令，仅脱敏/还原时读，不落日志）
  --older-than <天>   mappings prune：清理多少天前的批次（默认 30）
  --yes              mappings prune：确认真正删除（不加则只报告）
  -h, --help         显示本帮助

说明:
  - 输入可以是单个文件、多个文件或目录（递归处理）
  - 默认输出到源文件旁 <名>-redacted/ 或 <名>-restored/
  - --overwrite 会原子替换原文件（先写临时文件再 rename），但不可撤销
  - 每次脱敏都会在输出目录的 .pii-mappings/ 下汇总一份批次映射库，
    经大模型处理导致文件改名/换目录时，还原用 --mapping 指向该目录即可
  - 映射文件含明文原文，等同还原钥匙，勿与产物一起外发
  - --encrypt 用 scrypt+AES-256-GCM 加密映射库；口令优先取环境变量
    PII_MAPPING_PASSPHRASE，其次 --passphrase-file，两者都没有则报错
  - 还原时若发现占位符被模型改坏（全角冒号/多余空格/方括号），会列出
    「可能是 ⟦PII:…⟧」的候选，但**不会自动替换**——猜错等于填错人的资料
  - 只读格式（.pdf/.doc）只做检测，不写回原格式
`;

/**
 * 解析命令行参数。
 * @param {string[]} argv
 * @returns {{cmd: string, inputs: string[], opts: object}}
 */
function parseArgs(argv) {
  // mappings 子命令：pii mappings <list|prune> <目录>...
  const [rawCmd, ...rest] = argv;
  const cmd = rawCmd === 'mappings' && rest.length ? `mappings ${rest.shift()}` : rawCmd;
  const opts = {
    outDir: null, whitelist: null, rules: null, report: null,
    mappingCsv: false, overwrite: false, force: false,
    mapping: null,         // 还原时显式指定的映射来源（文件或目录）
    mappingDir: null,      // 脱敏时汇总映射库的落点，默认与 -o/输入目录同级
    encrypt: false,        // 映射库加密写入
    passphraseFile: null,  // 口令文件（首行即口令）
    olderThan: 30,         // mappings prune：清理多少天前的批次
    yes: false,            // mappings prune：确认真正删除
  };
  const inputs = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-o' || a === '--out') { opts.outDir = rest[++i]; }
    else if (a === '--overwrite') { opts.overwrite = true; }
    else if (a === '--force') { opts.force = true; }
    else if (a === '--mapping') { opts.mapping = rest[++i]; }
    else if (a === '--mapping-dir') { opts.mappingDir = rest[++i]; }
    else if (a === '--whitelist') { opts.whitelist = rest[++i]; }
    else if (a === '--rules') { opts.rules = rest[++i]; }
    else if (a === '--report') { opts.report = rest[++i]; }
    else if (a === '--mapping-csv') { opts.mappingCsv = true; }
    else if (a === '--encrypt') { opts.encrypt = true; }
    else if (a === '--passphrase-file') { opts.passphraseFile = rest[++i]; }
    else if (a === '--older-than') { opts.olderThan = Number(rest[++i]); }
    else if (a === '--yes') { opts.yes = true; }
    else if (a === '-h' || a === '--help') { opts.help = true; }
    else if (a.startsWith('-')) { throw new Error(`未知选项: ${a}`); }
    else inputs.push(a);
  }
  if (opts.overwrite && opts.outDir) {
    throw new Error('--overwrite 与 -o 互斥：覆盖写回不产生副本，无法同时指定输出目录');
  }
  return { cmd, inputs, opts };
}

/**
 * 递归展开目录为文件列表。只收已知扩展名，跳过输出目录。
 *
 * 过滤只在**目录展开**时生效：目录里混着 .exe/.zip 之类很常见，统统报错
 * 毫无意义。但用户**显式指定**的文件一律原样保留，让下游照常报
 * "不支持的格式"——静默跳过用户点名要处理的文件，退出码却是 0，比报错更糟。
 *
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
        // 跳过映射库目录与映射文件：它们是钥匙，不是待脱敏的正文。
        // 不跳过会把明文原文当输入再"脱敏"一遍，既浪费又生成一堆
        // xxx.mapping.csv.mapping.csv 套娃产物。
        if (name === MAPPING_DIR_NAME) continue;
        walk(path.join(p, name));
      }
      return;
    }
    if (p.endsWith('.mapping.csv')) return;
    if (SUPPORTED.has(path.extname(p).toLowerCase())) out.push(p);
  };
  for (const i of inputs) {
    if (!fs.existsSync(i)) throw new Error(`输入不存在: ${i}`);
    if (fs.statSync(i).isDirectory()) walk(i);
    else out.push(i);   // 显式文件：不过滤，让下游判定并给出退出码
  }
  return out;
}

/**
 * 取映射库口令。
 *
 * 口令**绝不从命令行参数读**——argv 在 `ps` 里可见，也会进 shell 历史。
 * 优先级：环境变量 PII_MAPPING_PASSPHRASE > --passphrase-file 的首行。
 *
 * @param {object} opts 已解析的命令行选项
 * @param {boolean} required 是否必须有口令（--encrypt 或读加密映射时为真）
 * @returns {string|null}
 */
function readPassphrase(opts, required) {
  const fromEnv = process.env.PII_MAPPING_PASSPHRASE;
  if (fromEnv) return fromEnv;
  if (opts.passphraseFile) {
    if (!fs.existsSync(opts.passphraseFile)) {
      throw new Error(`口令文件不存在: ${opts.passphraseFile}`);
    }
    const line = fs.readFileSync(opts.passphraseFile, 'utf8').replace(/^﻿/, '').split(/\r?\n/)[0];
    if (!line) throw new Error(`口令文件为空: ${opts.passphraseFile}`);
    return line;
  }
  if (required) {
    throw new Error('需要口令：设置环境变量 PII_MAPPING_PASSPHRASE，或用 --passphrase-file 指定口令文件（命令行传口令会留在 shell 历史里，不支持）');
  }
  return null;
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
async function processFile(file, mode, engine, sid, opts, baseDir, batchRecords, passphrase) {
  const res = { file, mode, ok: false, units: 0, replaced: 0, restored: 0, entities: {}, note: null, error: null };
  try {
    const { units, writable, note } = await extractUnits(file);
    res.units = units.length;
    res.note = note;
    if (note) res.readOnly = true;

    if (mode === 'scan' || !writable) {
      // scan，或只读格式：只统计命中，不落盘
      const genericSkipped = {};
      for (const u of units) {
        const rd = engine.redact(u.text, sid, file);
        res.replaced += rd.n_replaced;
        for (const [k, v] of Object.entries(rd.entity_counts)) res.entities[k] = (res.entities[k] || 0) + v;
        for (const [k, v] of Object.entries(rd.skipped_generic || {})) {
          genericSkipped[k] = (genericSkipped[k] || 0) + v;
        }
      }
      // ISSUES#3：因通用部门词黑名单被跳过的实体要可见——
      // 「财务部脱了、采购部没脱」不是 bug，是设计取舍，但必须告知。
      if (Object.keys(genericSkipped).length) res.skippedGeneric = genericSkipped;
      res.ok = true;
      return res;
    }

    // redact / restore
    const unitMap = new Map();
    // 全局占位符序号：同一文件内跨单元递增，避免两个单元都从 0001 开始
    const counters = {};
    const mappingRows = [];

    if (mode === 'redact') {
      const genericSkipped = {};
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
        for (const [k, v] of Object.entries(rd.skipped_generic || {})) {
          genericSkipped[k] = (genericSkipped[k] || 0) + v;
        }
      }
      // ISSUES#3：通用部门词跳过清单（与 scan 同口径）
      if (Object.keys(genericSkipped).length) res.skippedGeneric = genericSkipped;
    } else {
      // restore：映射来源支持"显式指定 / 产物旁 / 祖先目录映射库"三级回退。
      // 显式 --mapping 优先级最高——因为大模型处理后的文件路径往往与原产物无关。
      const found = resolveMapping(file, opts.mapping, passphrase);
      const map = found.map;
      for (const u of units) {
        const { text, n } = restoreWithMap(u.text, map);
        if (n) { unitMap.set(u.key, text); res.restored += n; }
        // 统计没还原的占位符：多批次映射库合并时冲突项会被剔除，
        // 必须告诉用户"这几个还原不了"，否则会以为还原完整了。
        const insp = inspectPlaceholders(u.text, map);
        res.placeholdersTotal = (res.placeholdersTotal || 0) + insp.total;
        if (insp.missing.length) {
          res.unresolved = res.unresolved || [];
          for (const ph of insp.missing) {
            if (!res.unresolved.includes(ph)) res.unresolved.push(ph);
          }
        }
        // B2 写侧预检：模型常把占位符写成全角冒号/多余空格/方括号，
        // 这类既不命中还原正则也不进 missing 统计，用户只看到「还原 0 处」。
        // 只报告候选，绝不自动替换——模糊匹配猜错等于填错人的资料。
        const near = findNearPlaceholders(u.text, map);
        if (near.length) {
          res.nearPlaceholders = res.nearPlaceholders || [];
          for (const item of near) {
            if (!res.nearPlaceholders.some((x) => x.found === item.found)) {
              res.nearPlaceholders.push(item);
            }
          }
        }
      }
      res.mappingUsed = found.sources.join(', ');
      res.mappingVia = found.via;
      if (found.conflicts) {
        res.mappingConflicts = found.conflicts;
        res.conflictDetails = [...(found.conflictDetails || new Map())].map(([ph, list]) => ({
          placeholder: ph,
          candidates: list.map((c) => ({ source: c.source, original: c.original })),
        }));
      }
    }

    // 输出目录用过去分词（-redacted / -restored），而不是命令名。
    const suffix = mode === 'redact' ? 'redacted' : 'restored';

    // 覆盖写回：先写临时文件，成功后再原子替换原文件。
    // 这样写入中途失败不会留下半截损坏的原文件。
    if (opts.overwrite) {
      const tmp = `${file}.pii-tmp`;
      await writeUnits(file, tmp, unitMap);
      fs.renameSync(tmp, file);          // 同目录 rename 在 Windows 上是原子的
      res.output = file;
      res.overwritten = true;
      // 覆盖模式下原文件名不变，映射用标准命名 <原文件>.mapping.csv，
      // 这样 restore 的 findMappingFor 能直接找到，无需特殊分支。
      if (mode === 'redact' && mappingRows.length) {
        res.mappingFile = writeMappingCsv(file, mappingRows, { passphrase });
        // 覆盖模式同样要进批次映射库：用户覆盖写回后把文件交给大模型，
        // 输出路径照样会变，没有批次库就没法还原。
        for (const r of mappingRows) batchRecords.push({ file, source: file, ...r });
      }
      res.ok = true;
      return res;
    }

    // 输出路径由 core 统一计算（含 restore 的 -redacted 剥离），两端口径一致。
    const outPath = outputPathFor(file, suffix, opts.outDir, baseDir);
    await writeUnits(file, outPath, unitMap);
    res.output = outPath;

    // 脱敏产物落盘映射：restore 靠它跨进程还原。
    // 映射与产物同目录同前缀，格式由 core 统一（含表头、BOM、类型列）。
    if (mode === 'redact' && mappingRows.length) {
      res.mappingFile = writeMappingCsv(outPath, mappingRows, { passphrase });
      // 同时把这一条的映射登记到批次集合，供汇总写库
      for (const r of mappingRows) batchRecords.push({ file: outPath, source: file, ...r });
    }
    res.ok = true;
  } catch (e) {
    res.error = e.message;
  }
  return res;
}

/**
 * 处理 `pii mappings list|prune`。
 *
 * 这两个子命令只碰映射库，不读写任何内容文件。prune 默认只报告不删——
 * 映射是还原的唯一钥匙，删掉就再也还原不了那批产物，必须显式 --yes。
 *
 * @param {'list'|'prune'} sub
 * @param {string[]} inputs 映射库目录（或其父目录）
 * @param {object} opts
 * @returns {number} 退出码
 */
function runMappings(sub, inputs, opts) {
  if (sub !== 'list' && sub !== 'prune') {
    process.stderr.write(`未知子命令: mappings ${sub}\n可用: mappings list | mappings prune\n`);
    return EXIT.USAGE;
  }
  if (!inputs.length) {
    process.stderr.write('错误: 未指定映射库目录\n');
    return EXIT.USAGE;
  }

  let passphrase = null;
  try {
    passphrase = readPassphrase(opts, false);
  } catch (e) {
    process.stderr.write(`错误: ${e.message}\n`);
    return EXIT.USAGE;
  }

  let any = false;
  for (const dir of inputs) {
    if (!fs.existsSync(dir)) {
      process.stderr.write(`错误: 目录不存在: ${dir}\n`);
      continue;
    }
    const batches = listMappingBatches(dir, passphrase);
    if (!batches.length) continue;
    any = true;

    if (sub === 'list') {
      process.stdout.write(`\n${dir}\n`);
      process.stdout.write(`  ${'批次'.padEnd(24)} ${'时间'.padEnd(21)} ${'条目'.padStart(6)}  文件数  加密\n`);
      for (const b of batches) {
        const when = b.createdAt ? b.createdAt.replace('T', ' ').slice(0, 19) : '(未知)';
        const entries = b.readable ? String(b.entries).padStart(6) : '  —   ';
        process.stdout.write(
          `  ${b.batch.padEnd(24)} ${when.padEnd(21)} ${entries}  ${String(b.files.length).padStart(6)}  `
          + `${b.encrypted ? '是' : '否'}${b.note ? `  (${b.note})` : ''}\n`,
        );
      }
      const total = batches.reduce((s, b) => s + (b.entries || 0), 0);
      process.stdout.write(`  共 ${batches.length} 个批次，${total} 条映射。\n`);
      const files = new Set(batches.flatMap((b) => b.files.map((f) => f.source)));
      if (files.size) {
        process.stdout.write('  涉及源文件：\n');
        for (const f of [...files].slice(0, 20)) process.stdout.write(`    ${f}\n`);
        if (files.size > 20) process.stdout.write(`    …（共 ${files.size} 个）\n`);
      }
      continue;
    }

    // prune：默认干跑。--yes 才真删。
    const dryRun = !opts.yes;
    const r = pruneMappingBatches(dir, { olderThanDays: opts.olderThan, dryRun, passphrase });
    process.stdout.write(`\n${dir}\n`);
    if (!r.removed.length) {
      process.stdout.write(`  没有超过 ${opts.olderThan} 天的批次，无需清理。\n`);
      continue;
    }
    process.stdout.write(
      `  ${dryRun ? '将清理' : '已清理'} ${r.removed.length} 个超过 ${opts.olderThan} 天的批次`
      + `（${(r.freedBytes / 1024).toFixed(1)} KB），保留 ${r.kept.length} 个：\n`
      + r.removed.map((b) => `    ${b}`).join('\n') + '\n',
    );
    if (dryRun) {
      process.stdout.write(
        '  这是预演，没有删任何文件。映射是还原的唯一钥匙，删掉就无法再还原那批产物。\n'
        + '  确认无误后加 --yes 执行删除。\n',
      );
    }
  }

  if (!any) process.stdout.write('未找到映射库（目录下没有 .pii-mappings/ 或里面没有批次）。\n');
  return EXIT.OK;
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
  if (!['redact', 'restore', 'scan', 'mappings list', 'mappings prune'].includes(cmd)) {
    process.stderr.write(`未知命令: ${cmd}\n\n${USAGE_TEXT}`);
    return EXIT.USAGE;
  }

  // mappings 子命令：只读/清理映射库，不处理文件内容，尽早分流。
  if (cmd.startsWith('mappings ')) {
    return runMappings(cmd.slice('mappings '.length), inputs, opts);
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

  // 覆盖写回是不可逆操作：必须显式 --force，且逐文件确认在提示里列出。
  if (opts.overwrite && !opts.force) {
    process.stderr.write(
      '错误: --overwrite 会直接改写原文件且不可撤销。\n'
      + '      确认无误请加 --force。将被覆盖的文件：\n'
      + files.map((f) => `        ${f}`).join('\n') + '\n',
    );
    return EXIT.USAGE;
  }
  if (opts.overwrite && cmd === 'scan') {
    process.stderr.write('错误: scan 只检测不写盘，不能与 --overwrite 同用\n');
    return EXIT.USAGE;
  }
  // --encrypt 只对 redact 有意义（scan 不写映射；restore 只读映射）。
  // 静默忽略会让用户以为这条命令也受加密保护，宁可报错。
  if (opts.encrypt && cmd !== 'redact') {
    process.stderr.write(
      `错误: --encrypt 只能与 redact 同用（当前命令: ${cmd}）。\n`
      + `      ${cmd === 'scan' ? 'scan 不产生映射库，无需加密。' : 'restore 只读取映射，加密与否由脱敏那一步决定。'}\n`,
    );
    return EXIT.USAGE;
  }

  const engine = makeEngine(opts);
  const sid = engine.registry.createSession();

  // 口令求值。
  //
  // 关键约束：**只要用户显式给了口令来源（--passphrase-file），就必须校验它**，
  // 哪怕这条命令根本不需要口令。否则 `redact --passphrase-file 写错路径`
  // （忘了加 --encrypt）会静默写成明文——用户以为自己加密了，实际没有。
  // 「以为加密了、实际没有」是最糟的失败模式，必须报错而不是静默降级。
  let passphrase = null;
  const wantsEncrypt = cmd === 'redact' && opts.encrypt;
  try {
    if (wantsEncrypt || cmd === 'restore') {
      passphrase = readPassphrase(opts, wantsEncrypt);
    } else if (opts.passphraseFile) {
      // 不需要口令，但用户给了文件：验一下，同时在 stderr 说明它不会被用到，
      // 避免用户误以为 scan/plain-redact 也加密了。
      readPassphrase(opts, false);
      process.stderr.write(
        '提示: 本次命令不产生映射库（或未加 --encrypt），口令不会被使用。\n'
        + '      要加密映射库请对 redact 加 --encrypt。\n',
      );
    }
  } catch (e) {
    process.stderr.write(`错误: ${e.message}\n`);
    return EXIT.USAGE;
  }

  // baseDir 用于在 -o 输出目录下保留相对结构。
  // 取「所有输入文件所在目录的公共祖先」——若用 process.cwd()，输入在别的
  // 盘符/目录时 path.relative 会返回绝对路径，拼进 outDir 后变成非法路径。
  const baseDir = (() => {
    if (inputs.length === 1 && fs.statSync(inputs[0]).isDirectory()) {
      return path.resolve(inputs[0]);
    }
    const dirs = files.map((f) => path.resolve(path.dirname(f)));
    if (!dirs.length) return process.cwd();
    let common = dirs[0];
    for (const d of dirs.slice(1)) {
      while (common && !d.startsWith(common + path.sep) && d !== common) {
        const up = path.dirname(common);
        if (up === common) break;
        common = up;
      }
    }
    return common || path.parse(dirs[0]).root;
  })();

  const results = [];
  // 批次映射集合：一次命令处理的所有文件的映射汇总，
  // 用于在大模型处理导致路径/文件名变化后仍能还原。
  const batchRecords = [];
  for (const f of files) {
    const r = await processFile(f, cmd, engine, sid, opts, baseDir, batchRecords, passphrase);
    results.push(r);
    const status = r.ok ? 'OK  ' : 'FAIL';
    const detail = r.error ? ` (${r.error})`
      : r.readOnly ? ` (只读检测，未回写)`
      : r.mode === 'restore' ? ` 还原 ${r.restored} 处`
      : ` 替换 ${r.replaced} 处`;
    process.stdout.write(`[${status}] ${f}${detail}\n`);
    // 失败项同时写 stderr：脚本/CI 通常只解析 stderr 判断错误原因
    if (!r.ok) process.stderr.write(`${f}: ${r.error}\n`);
  }

  // 汇总
  const failed = results.filter((r) => !r.ok);
  const totalReplaced = results.reduce((s, r) => s + r.replaced, 0);
  const totalRestored = results.reduce((s, r) => s + r.restored, 0);
  process.stdout.write(`\n共 ${results.length} 个文件，成功 ${results.length - failed.length}，失败 ${failed.length}`);
  if (cmd !== 'restore') process.stdout.write(`，累计替换 ${totalReplaced} 处`);
  if (cmd === 'restore') process.stdout.write(`，累计还原 ${totalRestored} 处`);
  process.stdout.write('\n');

  // 映射文件含原文，等同钥匙；必须提示用户，避免连同脱敏产物一起外发。
  // 加密后仍要提示——钥匙仍然在，只是锁上了，口令丢了就还原不了。
  const withMapping = results.filter((r) => r.mappingFile);
  if (withMapping.length) {
    process.stdout.write(
      (passphrase
        ? '\n⚠ 已生成映射文件（已加密，口令遗失则无法还原）：\n'
        : '\n⚠ 已生成映射文件（含明文原文，等同还原钥匙）：\n')
      + withMapping.map((r) => `    ${r.mappingFile}`).join('\n')
      + '\n  对外只发脱敏产物，切勿把 .mapping.csv 一起发出去。\n',
    );
  }

  // B2：近似占位符（被模型改坏但能猜出原型）。只报候选，不改内容。
  const withNear = results.filter((r) => r.nearPlaceholders && r.nearPlaceholders.length);
  if (withNear.length) {
    const uniq = new Map();
    for (const r of withNear) {
      for (const item of r.nearPlaceholders) if (!uniq.has(item.found)) uniq.set(item.found, item);
    }
    process.stdout.write(
      `\n⚠ 有 ${uniq.size} 种「疑似被改坏的占位符」未参与还原（不做自动替换）：\n`
      + [...uniq.values()].slice(0, 10).map((x) => `     ${x.found}  →  可能是 ${x.suggestion}`
        + (x.resolvable ? '（映射里有，可还原）' : '（映射里也没有，需核对）')).join('\n')
      + `${uniq.size > 10 ? `\n     …（共 ${uniq.size} 种）` : ''}\n`
      + '  原因：全角冒号、多余空格、方括号等写法不匹配占位符规范。\n'
      + '  处置：先用文本编辑器批量替换成上面「可能是」的形式，再跑一次 restore。\n',
    );
  }

  // 还原侧的两类警示：没还原的占位符、跨批次冲突。
  // 两者都必须在**有失败风险但退出码为 0** 时明确告知，否则用户会以为还原完好。
  const withUnresolved = results.filter((r) => r.unresolved && r.unresolved.length);
  if (withUnresolved.length) {
    const total = withUnresolved.reduce((s, r) => s + r.unresolved.length, 0);
    process.stdout.write(
      `\n⚠ 有 ${total} 种占位符没有在映射里找到对应原文，已原样保留未替换：\n`
      + withUnresolved.map((r) => `    ${r.file}: ${r.unresolved.slice(0, 5).join(' ')}`
        + `${r.unresolved.length > 5 ? ` …（共 ${r.unresolved.length} 种）` : ''}`).join('\n')
      + '\n  常见原因：该文件用了别的批次的映射；或大模型改坏了占位符格式。\n'
      + '  可用 --mapping 指定正确的映射文件/目录后重试。\n',
    );
  }

  // ISSUES#3：通用部门词跳过提示——同列内「有的脱有的不脱」必须给原因，
  // 否则用户以为工具出了 bug。默认行为不改（黑名单是合理取舍），只做可观测。
  const withGenericSkipped = results.filter((r) => r.skippedGeneric && Object.keys(r.skippedGeneric).length);
  if (withGenericSkipped.length) {
    const all = {};
    for (const r of withGenericSkipped) {
      for (const [k, v] of Object.entries(r.skippedGeneric)) all[k] = (all[k] || 0) + v;
    }
    const words = Object.keys(all).sort((a, b) => all[b] - all[a]);
    process.stdout.write(
      `\nℹ 有 ${words.length} 个通用部门/职能词被识别但按设计未脱敏（共 `
      + Object.values(all).reduce((s, v) => s + v, 0) + ` 处）：\n`
      + words.map((w) => `    ${w} ×${all[w]}`).join('\n')
      + '\n  原因：通用职能词（部门名等）不是个人信息，脱掉反而降低可读性。\n'
      + '  如需脱敏，请用自定义规则（--rules）或把它们加入正则规则文件。\n',
    );
  }

  const withConflicts = results.filter((r) => r.mappingConflicts);
  if (withConflicts.length) {
    const n = withConflicts.reduce((s, r) => s + r.mappingConflicts, 0);
    process.stdout.write(
      `\n⚠ 映射来源之间有 ${n} 个占位符指向不同原文，已跳过不还原：\n`
      + withConflicts.slice(0, 3).flatMap((r) => (r.conflictDetails || []).slice(0, 3).map((c) =>
        `    ${c.placeholder}\n`
        + c.candidates.map((x) => `      ${x.original}  ← ${path.basename(x.source)}`).join('\n')))
        .join('\n')
      + '\n  原因：不同批次的占位符编号各自从 0001 开始，合并后会重号。\n'
      + '  处置：用 --mapping 指向**这一次**脱敏产生的那个 .csv，不要指向整个 .pii-mappings 目录。\n'
      + '  宁可留占位符也不猜——猜错会把别人的原文填进来。\n',
    );
  }

  // 批次映射库：把本次所有映射汇总到一处。
  // 这是应对"经大模型处理后文件改名/换目录"的关键——还原时不必再依赖
  // 产物旁那份 .mapping.csv，用 --mapping 指向这个目录即可。
  let mappingSet = null;
  if (cmd === 'redact' && batchRecords.length) {
    const setRoot = opts.mappingDir
      ? path.resolve(opts.mappingDir)
      : (opts.outDir ? path.resolve(opts.outDir) : baseDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try {
      mappingSet = writeMappingSet(setRoot, stamp, batchRecords, { passphrase });
    } catch (e) {
      process.stderr.write(`警告: 批次映射库写入失败（${e.message}）\n`);
    }
    if (mappingSet) {
      process.stdout.write(
        `\n批次映射库（还原时用 --mapping 指向此目录）:\n`
        + `    目录  ${mappingSet.dir}\n`
        + `    汇总  ${mappingSet.file}\n`
        + `    索引  ${mappingSet.indexPath}\n`
        + `  共 ${batchRecords.length} 条映射，覆盖 ${withMapping.length} 个文件。\n`
        + (mappingSet.encrypted
          ? `  已加密（scrypt + AES-256-GCM）：还原时必须提供同一口令，\n`
            + `  否则会报「口令错误或文件已被改动」，不会静默还原失败。\n`
          : `  ⚠ 明文存储：含原文，等同还原钥匙，切勿与产物一起外发。\n`),
      );
    }
  }

  if (opts.report) {
    fs.mkdirSync(path.dirname(path.resolve(opts.report)), { recursive: true });
    fs.writeFileSync(opts.report, JSON.stringify({
      command: cmd, generatedAt: new Date().toISOString(),
      files: results.map((r) => ({ ...r, entities: r.entities })),
      summary: {
        total: results.length, failed: failed.length,
        replaced: totalReplaced, restored: totalRestored,
        // B2：被模型改坏、未参与还原的占位符（只报告，从不自动替换）
        nearPlaceholders: results.reduce((s, r) => s + (r.nearPlaceholders?.length || 0), 0),
      },
      // ISSUES#4/#3：机器可读的边界说明。还原对 OOXML 只保证内容等价不保证
      // 字节一致（原文件可能把中文存成 XML 数字实体，还原后写成直接字符）；
      // skippedGeneric 汇总在 files[].skippedGeneric 里。
      notes: cmd === 'restore'
        ? ['restore 保证内容等价而非字节一致：OOXML 文本节点若原为 XML 数字实体，还原后写成直接字符，文件哈希会变。']
        : [],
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