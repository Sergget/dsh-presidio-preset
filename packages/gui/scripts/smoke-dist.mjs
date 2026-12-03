// 冒烟：用打包产物（resources/core）里的引擎真实跑一次脱敏与文档解析。
//
// 为什么必须做：asar/extraResources 里「文件在」不等于「能加载」。
// fflate 之类的依赖若没打进去，只有真正解析 docx 时才会炸。
//
// 用法: node packages/gui/scripts/smoke-dist.mjs [dist 目录]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUI = path.resolve(HERE, '..');
const DIST = path.resolve(GUI, process.argv[2] || 'dist');
const CORE = path.join(DIST, 'win-unpacked', 'resources', 'core');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { failures.push(name); console.log(`FAIL ${name}${detail ? ' <- ' + detail : ''}`); }
}

async function main() {
  check('resources/core 存在', fs.existsSync(CORE), CORE);

  const core = await import(pathToFileURL(path.join(CORE, 'src', 'index.mjs')).href);
  check('引擎可加载', typeof core.Engine === 'function');

  const eng = new core.Engine({ dbPath: ':memory:' });
  const sid = eng.registry.createSession();
  const r = eng.redact('钟丽娜 13800138000', sid, 'smoke');
  check('脱敏命中人名与号码', /PII:PERSON/.test(r.text) && /PII:PHONE_NUMBER/.test(r.text), r.text);
  // 单独出现的通用部门词按设计不替换，但必须在 skipped_generic 里可见（ISSUES#3）。
  // 用独立 session：同一 session 里已有实体时，通用词的判定会跟着变，
  // 那不是这里要验的东西（tests/node/generic-skip.mjs 已单独覆盖各种组合）。
  const r2 = eng.redact('采购部\n', eng.registry.createSession(), 'smoke');
  check('通用部门词被跳过且可观测', r2.skipped_generic && r2.skipped_generic['采购部'] === 1,
    `${r2.text} / ${JSON.stringify(r2.skipped_generic)}`);

  // 文档层要能真解析 OOXML——这一步才会真正用到 fflate
  const docs = await import(pathToFileURL(path.join(CORE, 'src', 'documents', 'index.mjs')).href);
  check('文档层可加载', typeof docs.extractUnits === 'function');

  const xlsx = await import(pathToFileURL(path.join(CORE, 'src', 'documents', 'ooxml.mjs')).href);
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-dist-smoke-'));
  try {
    // 造一个最小 xlsx（含 docProps，覆盖 ISSUES#2 的路径）。
    // fflate 从仓库根取：这里只验证 core 的文档层逻辑，压缩库不是被测对象。
    const { zipSync } = await import('fflate');
    const enc = new TextEncoder();
    const p = path.join(T, 't.xlsx');
    fs.writeFileSync(p, zipSync({
      '[Content_Types].xml': enc.encode('<Types/>'),
      'docProps/core.xml': enc.encode('<?xml version="1.0"?><cp:coreProperties xmlns:cp="x" xmlns:dc="y"><dc:creator>张伟</dc:creator></cp:coreProperties>'),
      'xl/worksheets/sheet1.xml': enc.encode('<?xml version="1.0"?><worksheet><row r="1"><c r="A1" t="inlineStr"><is><t>钟丽娜 13800138000</t></is></c></row></worksheet>'),
    }));
    const units = xlsx.extractXlsx(p).units;
    check('xlsx 解析成功（fflate 可用）', units.length === 2, JSON.stringify(units.map((u) => u.key)));
    check('docProps 被提取', units.some((u) => u.key.startsWith('docprops:')), JSON.stringify(units.map((u) => u.key)));
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }

  console.log(`\nDIST_SMOKE ${pass} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error('SMOKE_ERROR', e); process.exit(1); });
