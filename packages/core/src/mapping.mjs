// 映射库：脱敏产生的「占位符 → 原文」集合，独立于文件路径存放。
//
// 为什么需要它：真实工作流是
//
//     原始文件 → 脱敏 → 交给大模型处理 → 拿到结果 → 还原
//
// 大模型处理后的文件**路径、文件名、甚至文件数量都可能变了**，占位符也可能
// 散落到别的文件里。此时按「文件旁找 .mapping.csv」的规则必然找不到映射。
//
// 因此提供三种还原入口：
//   1. 单文件映射  `<产物>.mapping.csv`（默认，紧邻产物）
//   2. 目录映射    `<目录>/.pii-mappings/` 下汇总该次脱敏的全部映射
//   3. 映射库文件  任意位置的单个 .csv，由用户显式指定
//
// 三者格式完全一致（同一份 CSV schema），可以互相替代——用户手上有哪个就用哪个。

import fs from 'node:fs';
import path from 'node:path';
import { isEncryptedText, encryptText, decryptText } from './mapping-crypto.mjs';

/** 占位符正则 */
export const PH_RE = /⟦PII:([A-Z_]+):(\d+)⟧/g;

/** 目录级映射的存放子目录名 */
export const MAPPING_DIR_NAME = '.pii-mappings';

/** CSV 表头，读写共用 */
export const MAPPING_HEADER = 'idx,ptype,placeholder,original';

/** 加密映射文件的扩展名后缀（`x.csv.enc`），便于与明文区分 */
export const ENC_SUFFIX = '.enc';

/**
 * 取占位符的实体类型。
 * @param {string} ph
 * @returns {string}
 */
export function placeholderType(ph) {
  const m = /⟦PII:([A-Z_]+):/.exec(ph);
  return m ? m[1] : 'UNKNOWN';
}

/**
 * 解析一行 CSV（支持双引号与内部 "" 转义）。
 *
 * 注意：本函数**不跨行**。字段内含换行时必须用 parseMapping/parseCsvRecords，
 * 它们按字符流解析整段文本，不会在引号内断开。
 *
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
    } else if (ch === '"') {
      q = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else cur += ch;
  }
  cells.push(cur);
  return cells;
}

/**
 * 按字符流解析整段 CSV 文本，正确处理**引号内的换行**。
 *
 * 为什么不能用 split(/\r?\n/) + parseCsvLine：原文里含换行（多行地址、
 * 带格式的公文段落）时，serializeMapping 会把它写成带引号的跨行字段，
 * 按行切分会把它截断成两行，还原出残缺原文。
 *
 * @param {string} text
 * @returns {string[][]} 行 → 单元格
 */
export function parseCsvRecords(text) {
  const s = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
      continue;
    }
    if (ch === '"') { q = true; continue; }
    if (ch === ',') { row.push(cur); cur = ''; continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  // 丢弃完全空白的行（尾部换行会产生一行 ['']）
  return rows.filter((r) => r.some((c) => c !== ''));
}

/**
 * 把映射行序列化为 CSV 文本（含 BOM，Excel 可直接打开）。
 * @param {Array<{placeholder: string, original: string}>} rows
 * @returns {string}
 */
export function serializeMapping(rows) {
  const esc = (s) => (/[",\r\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
  const body = [MAPPING_HEADER]
    .concat(rows.map((r, i) => [i, placeholderType(r.placeholder), esc(r.placeholder), esc(r.original)].join(',')))
    .join('\r\n');
  return `﻿${body}\r\n`;
}

/**
 * 解析映射 CSV 文本为 Map<占位符, 原文>。
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseMapping(text) {
  const rows = parseCsvRecords(text);
  const map = new Map();
  // 首行是表头；若首行不像表头（没有 placeholder 字样）也按数据读，容错
  const start = rows.length && rows[0].some((c) => /placeholder/i.test(c)) ? 1 : 0;
  for (const r of rows.slice(start)) {
    const [, , ph, orig] = r;
    if (ph) map.set(ph, orig ?? '');
  }
  return map;
}

/**
 * 写单个映射文件（紧邻产物）。
 *
 * 传 passphrase 时写入加密内容（文件名不变，读侧按首行标识自动识别），
 * 这样「映射在哪」的定位规则完全不受加密影响。
 *
 * @param {string} outPath 产物路径，映射写成 `<outPath>.mapping.csv`
 * @param {Array<{placeholder: string, original: string}>} rows
 * @param {{passphrase?: string}} [opts]
 * @returns {string|null}
 */
export function writeMappingCsv(outPath, rows, opts = {}) {
  if (!rows.length) return null;
  const p = `${outPath}.mapping.csv`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const csv = serializeMapping(rows);
  fs.writeFileSync(p, opts.passphrase ? encryptText(csv, opts.passphrase) : csv, 'utf8');
  return p;
}

/**
 * 生成一个不会与已有文件冲突的批次名。
 *
 * 为什么需要：批次名原本是精确到秒的时间戳，同一秒内跑两次脱敏（脚本批处理、
 * CI、连续两条命令）就会命中同名文件，**后一批静默覆盖前一批的映射**，
 * 前一批产物从此无法还原。这里在重名时追加 -2、-3 递增后缀，绝不覆盖。
 *
 * @param {string} dir 映射库目录
 * @param {string} base 期望的批次名（通常为时间戳）
 * @returns {string} 可用的批次名
 */
export function uniqueBatchName(dir, base) {
  const taken = (name) => fs.existsSync(path.join(dir, `${name}.csv`))
    || fs.existsSync(path.join(dir, `${name}.index.json`));
  if (!taken(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken(candidate)) return candidate;
  }
  // 极端情况下用随机后缀兜底，保证一定不覆盖
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * 写目录级映射集合：在 rootDir/.pii-mappings/ 下按批次汇总。
 *
 * 用途：一次脱敏处理「一批文件 / 一个目录」时，产出一个汇总映射，
 * 还原时不依赖任何单个文件的路径——用户把大模型处理后的文件随便放哪都行。
 *
 * @param {string} rootDir 批次根目录
 * @param {string} batchName 批次名（通常用时间戳）
 * @param {Array<{file: string, source: string, placeholder: string, original: string}>} records
 * @param {{passphrase?: string}} [opts] 传口令则批次 CSV 与索引一并加密
 * @returns {{dir: string, file: string, indexPath: string, batch: string, encrypted: boolean}|null}
 */
export function writeMappingSet(rootDir, batchName, records, opts = {}) {
  if (!records.length) return null;
  const dir = path.join(rootDir, MAPPING_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });

  // 批次名去重：同名会静默覆盖上一批的映射，导致那批产物永久无法还原
  const batch = uniqueBatchName(dir, batchName);

  // 1. 汇总 CSV：所有文件的映射合一（占位符本身全局唯一，直接合并即可）
  const csvPath = path.join(dir, `${batch}.csv`);
  const csv = serializeMapping(records);
  fs.writeFileSync(csvPath, opts.passphrase ? encryptText(csv, opts.passphrase) : csv, 'utf8');

  // 2. 索引 JSON：记录这次处理了哪些源文件、各自产出在哪
  //    先按 file 归并计数（O(n)），再生成 files 数组；
  //    旧写法在 map 回调里对每个 file 全量 filter，是 O(n²)。
  //
  //    索引同样加密：文件名本身可能就是 PII（「张三-2026工资.xlsx」），
  //    只加密码表而不加密索引，等于把姓名留在盘上。
  const perFile = new Map();
  for (const r of records) {
    const cur = perFile.get(r.file);
    if (cur) cur.count++;
    else perFile.set(r.file, { source: r.source, output: r.file, count: 1 });
  }
  const index = {
    batch,
    createdAt: new Date().toISOString(),
    rootDir,
    files: [...perFile.values()],
  };
  const indexPath = path.join(dir, `${batch}.index.json`);
  const indexJson = JSON.stringify(index, null, 2);
  fs.writeFileSync(indexPath, opts.passphrase ? encryptText(indexJson, opts.passphrase) : indexJson, 'utf8');

  return { dir, file: csvPath, indexPath, batch, encrypted: Boolean(opts.passphrase) };
}

/**
 * 列出映射库目录下的批次。
 *
 * 为什么需要：`.pii-mappings/` 每跑一次脱敏就多一对文件，永不自动清理。
 * 用户面对一堆时间戳命名的文件，既不知道哪批是哪个文件、也不敢删。
 * 这个函数把批次读成可读的清单（时间 / 源文件 / 条目数 / 是否加密）。
 *
 * @param {string} dir 映射库目录（`<根>/.pii-mappings`，或直接给根目录）
 * @param {string|null} [passphrase] 加密批次需要口令才能读到文件列表
 * @param {{skipCounts?: boolean}} [opts] skipCounts=true 时不解析映射 CSV 的条目数
 * @returns {Array<{batch: string, createdAt: string|null, csvPath: string,
 *                  indexPath: string|null, encrypted: boolean, entries: number|null,
 *                  files: Array<{source: string, output: string, count: number}>,
 *                  readable: boolean, note: string|null}>}
 */
export function listMappingBatches(dir, passphrase = null, opts = {}) {
  // 允许传根目录：若其下存在 .pii-mappings 就用它
  let realDir = dir;
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    const sub = path.join(dir, MAPPING_DIR_NAME);
    if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) realDir = sub;
  } else {
    return [];
  }

  let names;
  try { names = fs.readdirSync(realDir); } catch { return []; }

  const batches = names.filter((n) => n.endsWith('.csv')).map((n) => n.slice(0, -4)).sort();
  const out = [];
  for (const batch of batches) {
    const csvPath = path.join(realDir, `${batch}.csv`);
    const idxPath = path.join(realDir, `${batch}.index.json`);
    const entry = {
      batch, createdAt: null, csvPath,
      indexPath: fs.existsSync(idxPath) ? idxPath : null,
      encrypted: false, entries: null, files: [], readable: true, note: null,
    };

    // 加密判定只看文件头，不必解密整份
    const head = safeReadHead(csvPath);
    entry.encrypted = isEncryptedText(head);

    // 条目数：解密后按映射 CSV 解析。
    // prune 只用时间，跳过这一步能省掉每个批次一次 scrypt 解密
    // （实测 30 个加密批次 3.2 秒，几乎全耗在这儿）。
    if (!opts.skipCounts) {
      try {
        entry.entries = readMappingCsv(csvPath, passphrase).size;
      } catch (e) {
        entry.readable = false;
        entry.note = entry.encrypted ? '已加密，需要口令' : e.message;
      }
    }

    // 索引里的时间与源文件列表（加密索引同样需要口令）
    if (entry.indexPath) {
      try {
        const raw = fs.readFileSync(entry.indexPath, 'utf8');
        const json = isEncryptedText(raw) ? decryptText(raw, passphrase) : raw;
        const obj = JSON.parse(json);
        entry.createdAt = obj.createdAt || null;
        entry.files = Array.isArray(obj.files) ? obj.files : [];
      } catch {
        if (!entry.note) entry.note = '索引无法读取（可能已加密，需要口令）';
      }
    }
    out.push(entry);
  }
  // 时间新→旧；无时间的排最后
  out.sort((a, b) => String(b.createdAt ?? b.batch).localeCompare(String(a.createdAt ?? a.batch)));
  return out;
}

/**
 * 清理映射库里的旧批次。
 *
 * 为什么默认是「干跑」：映射是还原的唯一钥匙，删掉就再也还原不了那批产物。
 * 调用方必须显式传入 dryRun:false 才真删——宁可多问一次，不可静默丢数据。
 *
 * @param {string} dir 映射库目录或根目录
 * @param {{olderThanDays?: number, dryRun?: boolean, passphrase?: string|null}} opts
 * @returns {{removed: string[], kept: string[], freedBytes: number, dryRun: boolean}}
 */
export function pruneMappingBatches(dir, opts = {}) {
  const { olderThanDays = 30, dryRun = true, passphrase = null } = opts;
  let realDir = dir;
  const sub = path.join(dir, MAPPING_DIR_NAME);
  if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) realDir = sub;

  const cutoff = Date.now() - olderThanDays * 24 * 3600 * 1000;
  // 必须带口令读：加密批次的 createdAt 在加密的索引里，
  // 不给口令就永远读不到时间，会被 mtime 兜底成"不超期"，等于无法清理。
  // prune 只看时间与文件，不需要条目数——跳过解密可以快很多
  const batches = listMappingBatches(realDir, passphrase, { skipCounts: true });
  const removed = [];
  const kept = [];
  let freedBytes = 0;

  for (const b of batches) {
    // 判据优先用索引里的 createdAt；索引读不到时退回文件 mtime，
    // 两者都拿不到就保守地保留（宁可不删，不可误删）。
    let ts = b.createdAt ? Date.parse(b.createdAt) : NaN;
    if (!Number.isFinite(ts)) {
      try { ts = fs.statSync(b.csvPath).mtimeMs; } catch { ts = NaN; }
    }
    const stale = Number.isFinite(ts) && ts < cutoff;
    if (!stale) { kept.push(b.batch); continue; }

    removed.push(b.batch);
    const targets = [b.csvPath, b.indexPath].filter(Boolean);
    for (const p of targets) {
      try {
        if (dryRun) {
          freedBytes += fs.statSync(p).size;
        } else {
          freedBytes += fs.statSync(p).size;
          fs.rmSync(p, { force: true });
        }
      } catch { /* 文件已不在：不计入，不报错 */ }
    }
  }
  return { removed, kept, freedBytes, dryRun };
}

/**
 * 读一个映射 CSV（明文或加密容器均可）。
 *
 * 加密文件未提供口令时抛错而不是返回空 Map——静默返回空会让调用方
 * 以为「没有映射」，进而放弃还原却不报警。
 *
 * @param {string} csvPath
 * @param {string|null} [passphrase]
 * @returns {Map<string, string>}
 */
export function readMappingCsv(csvPath, passphrase = null) {
  const raw = fs.readFileSync(csvPath, 'utf8');
  if (isEncryptedText(raw)) return parseMapping(decryptText(raw, passphrase));
  return parseMapping(raw);
}

/**
 * 收集一个目录下所有可用的映射来源（统一返回可读的 Map）。
 *
 * 支持：
 *   - 目录本身是 .pii-mappings → 读其中所有 .csv
 *   - 目录下所有 *.mapping.csv（递归）
 *   - 目录下的 .pii-mappings/*.csv（递归）
 *
 * 多个来源会**合并**——不同批次的占位符可能重号，冲突时以先读到的为准，
 * 并在返回值里报告冲突数，由调用方决定是否提示用户。
 *
 * @param {string} dir
 * @param {string|null} [passphrase] 遇到加密映射时用它解密
 * @returns {{map: Map<string,string>, sources: string[], conflicts: number,
 *            conflictDetails: Map, encrypted: string[], decryptFailed: string[]}}
 */
export function collectMappingsInDir(dir, passphrase = null) {
  const map = new Map();
  // 冲突详情：占位符 → 出现过的不同原文（带来源）。还原时这类占位符不能猜，
  // 猜错就是把 A 的姓名填进 B 的文件，比"没还原"严重得多。
  const conflictDetails = new Map();
  // 每个占位符的**首个**来源文件，用于冲突详情里回溯"这份原文来自哪"
  const firstSource = new Map();
  const sources = [];
  // 加密来源与解密失败的来源：没口令时用户必须知道「文件在，但我读不了」，
  // 而不是看到一句笼统的「未找到映射」。
  const encrypted = [];
  const decryptFailed = [];

  const csvFiles = [];
  const walk = (d, depth = 0) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        // 跳过明显与映射无关的大目录，避免全盘扫描
        if (e.name === 'node_modules' || e.name === '.git') continue;
        walk(p, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.csv')
        && (e.name.endsWith('.mapping.csv') || d.endsWith(MAPPING_DIR_NAME))) {
        csvFiles.push(p);
      }
    }
  };
  walk(dir);
  csvFiles.sort();

  for (const f of csvFiles) {
    let m;
    try {
      m = readMappingCsv(f, passphrase);
    } catch (e) {
      // 加密但没口令 / 口令错：记录下来交给调用方提示，不能当成"这里没有映射"
      if (isEncryptedText(safeReadHead(f))) {
        encrypted.push(f);
        decryptFailed.push(f);
      }
      continue;
    }
    if (isEncryptedText(safeReadHead(f))) encrypted.push(f);
    sources.push(f);
    for (const [k, v] of m) {
      if (!map.has(k)) {
        map.set(k, v);
        firstSource.set(k, f);
      } else if (map.get(k) !== v) {
        if (!conflictDetails.has(k)) {
          conflictDetails.set(k, [{ source: firstSource.get(k), original: map.get(k) }]);
        }
        conflictDetails.get(k).push({ source: f, original: v });
      }
    }
  }

  // 有冲突的占位符从合并结果里剔除：宁可留占位符，也不能填错原文。
  // 调用方通过 conflicts > 0 与 conflictDetails 提示用户指定单个批次。
  for (const k of conflictDetails.keys()) map.delete(k);

  return {
    map, sources, conflicts: conflictDetails.size, conflictDetails,
    encrypted, decryptFailed,
  };
}

/**
 * 只读文件开头几行，判断是不是加密容器（避免为判断格式整文件读取）。
 * @param {string} f
 * @returns {string}
 */
function safeReadHead(f) {
  try {
    const fd = fs.openSync(f, 'r');
    try {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(fd, buf, 0, 64, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * 为还原定位映射。按优先级依次尝试：
 *
 *   1. 显式指定的映射来源（文件 / 目录），最高优先级
 *   2. 产物附近的 <file>.mapping.csv
 *   3. 产物祖先目录里的 .pii-mappings/*.csv
 *
 * @param {string} file 待还原文件
 * @param {string|null} explicit 用户显式指定的映射文件或目录
 * @param {string|null} [passphrase] 映射库口令（加密时需要）
 * @returns {{map: Map<string,string>, sources: string[], conflicts: number, via: string}}
 * @throws 找不到任何映射时抛出
 */
export function resolveMapping(file, explicit = null, passphrase = null) {
  // 1. 显式来源
  if (explicit) {
    const st = fs.existsSync(explicit) ? fs.statSync(explicit) : null;
    if (!st) throw new Error(`指定的映射路径不存在: ${explicit}`);
    if (st.isDirectory()) {
      const r = collectMappingsInDir(explicit, passphrase);
      // 有加密文件却没口令时，"没找到映射"是误导性的——必须让用户知道要提供口令
      if (!r.map.size && !r.conflicts) {
        if (r.decryptFailed.length) {
          throw new Error(
            `目录内有加密映射但无法解密（需要 --passphrase-file 或环境变量 PII_MAPPING_PASSPHRASE）: ${r.decryptFailed.join(', ')}`,
          );
        }
        throw new Error(`目录内没有找到映射文件: ${explicit}`);
      }
      return { ...r, via: 'explicit-dir' };
    }
    const map = readMappingCsv(explicit, passphrase);
    return { map, sources: [explicit], conflicts: 0, conflictDetails: new Map(), via: 'explicit-file' };
  }

  // 2. 产物旁边
  const sibling = `${file}.mapping.csv`;
  if (fs.existsSync(sibling)) {
    return {
      map: readMappingCsv(sibling, passphrase), sources: [sibling],
      conflicts: 0, conflictDetails: new Map(), via: 'sibling',
    };
  }

  // 3. 向上找 .pii-mappings（最多 5 层）
  let dir = path.dirname(file);
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, MAPPING_DIR_NAME);
    if (fs.existsSync(candidate)) {
      const r = collectMappingsInDir(candidate, passphrase);
      // 有冲突时 map 可能为空，但这不是"没找到映射"——必须把冲突信息
      // 交给调用方提示用户，否则用户只会看到一句误导性的"未找到"。
      if (r.map.size || r.conflicts) return { ...r, via: 'ancestor-set' };
      // 同上：加密映射解不开时必须明说，不能让用户去找不存在的明文文件
      if (r.decryptFailed.length) {
        throw new Error(
          `祖先目录有加密映射但无法解密（需要 --passphrase-file 或环境变量 PII_MAPPING_PASSPHRASE）: ${candidate}`,
        );
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }

  throw new Error(`未找到映射文件。可用 --mapping 指定映射 CSV 或包含映射的目录（查找过: ${sibling} 及其祖先目录）`);
}

/**
 * 用映射还原文本。
 *
 * 未命中映射的占位符**原样保留**——这比猜一个原文安全。
 * 调用方可通过 n < 出现次数 判断有占位符没还原。
 *
 * @param {string} text
 * @param {Map<string,string>} map
 * @returns {{text: string, n: number}}
 */
export function restoreWithMap(text, map) {
  let n = 0;
  const out = text.replace(PH_RE, (ph) => {
    const orig = map.get(ph);
    if (orig === undefined) return ph;
    n++;
    return orig;
  });
  return { text: out, n };
}

/**
 * 查找「近似占位符」——被大模型改坏、但仍能猜出原型的那种。
 *
 * 为什么单独做：模型经常把占位符写成全角冒号 `⟦PII：PERSON:0001⟧`、
 * 多加空格 `⟦PII: PERSON:0001⟧`、或者把方括号换成 `[[PII:PERSON:0001]]`。
 * 这些在还原时既不命中 PH_RE，也不进 missing 统计，用户只会看到「还原 0 处」
 * 却不知道为什么。
 *
 * **只做候选报告，绝不自动替换**——模糊匹配必然有误判，猜错就是把甲的原文
 * 填进乙的位置，比不还原严重得多。调用方把 candidates 展示给用户自行决定。
 *
 * @param {string} text
 * @param {Map<string,string>} map 可用映射，用于判断候选能否还原
 * @returns {Array<{found: string, suggestion: string|null, index: number, resolvable: boolean}>}
 */
export function findNearPlaceholders(text, map) {
  const out = [];
  const seen = new Set();
  const s = String(text);
  // 宽松扫描：只要包含 PII 关键字与「类型:数字」的形状，就算疑似占位符。
  // 用宽松正则先扫，再用严格正则排除真正合规的（它们已由 PH_RE 处理）。
  const LOOSE = /[⟦\[［【(（]{1,2}\s*P\s*I\s*I\s*[:：]\s*([A-Za-z_]+)\s*[:：]\s*(\d+)\s*[⟧\]］】)）]{1,2}/gi;
  // 合规占位符用独立正则判断：PH_RE 带 g 标志且是模块级共享对象，
  // 在循环里 test() 会推进 lastIndex，产生跨调用的隐式状态。
  const STRICT = /^⟦PII:[A-Z_]+:\d+⟧$/;
  for (const m of s.matchAll(LOOSE)) {
    const found = m[0];
    if (STRICT.test(found)) continue;   // 合规的交给 PH_RE 处理，不在这里报
    if (seen.has(found)) continue;
    seen.add(found);
    // 给出规范形态建议：类型统一大写、编号去前导零后按原位数补足
    const suggestion = `⟦PII:${m[1].toUpperCase()}:${m[2].padStart(4, '0')}⟧`;
    out.push({
      found,
      suggestion,
      index: m.index,
      resolvable: map ? map.has(suggestion) : false,
    });
  }
  return out;
}

/**
 * 统计文本里的占位符，以及其中有多少能在给定映射里找到。
 *
 * 用途：还原后提示「N 个占位符没有对应映射」——多批次映射库合并时
 * 冲突占位符会被剔除，用户需要知道这些没还原。
 *
 * @param {string} text
 * @param {Map<string,string>} map
 * @returns {{total: number, resolved: number, missing: string[]}}
 */
export function inspectPlaceholders(text, map) {
  const missing = [];
  let total = 0;
  let resolved = 0;
  for (const m of String(text).matchAll(PH_RE)) {
    total++;
    if (map.has(m[0])) resolved++;
    else if (!missing.includes(m[0])) missing.push(m[0]);
  }
  return { total, resolved, missing };
}

/**
 * 映射文件路径（紧邻产物）。
 * @param {string} outPath
 * @returns {string}
 */
export function mappingPathFor(outPath) {
  return `${outPath}.mapping.csv`;
}

/**
 * 兼容旧接口：在产物附近找映射。
 * @param {string} file
 * @returns {string|null}
 */
export function findMappingFor(file) {
  try {
    const r = resolveMapping(file);
    return r.sources[0] ?? null;
  } catch {
    return null;
  }
}
