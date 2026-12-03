// 临时探针：定位欧阳修 3 字候选被拒的位置
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SRC = 'E:/Code/dsh-presidio-preset/packages/core/src/recognizers.mjs';
const src = fs.readFileSync(SRC, 'utf8');

const patched = src
  .replace('if (length === 3 && end < n && isCjk(text[end])) continue;',
    'if (length === 3 && end < n && isCjk(text[end])) { console.log("REJ right-cjk", probe); continue; }')
  .replace('if (PERSON_STOPWORDS.has(probe)) continue;',
    'if (PERSON_STOPWORDS.has(probe)) { console.log("REJ stop", probe); continue; }')
  .replace('if ([...probe].slice(1).some((c) => NON_NAME_CHARS.has(c) && !NUMBER_CHARS.has(c) && c !== "一")) continue;',
    'if ([...probe].slice(1).some((c) => NON_NAME_CHARS.has(c) && !NUMBER_CHARS.has(c) && c !== "一")) { console.log("REJ nonname", probe); continue; }')
  .replace('if (covered.has(`${i},${end}`)) break;',
    'if (covered.has(`${i},${end}`)) { console.log("REJ covered", probe); break; }')
  .replace('if (!leftContextOk(text, i)) {',
    'if (!leftContextOk(text, i)) { console.log("LEFTCTX-FAIL", probe, length);');

const tmp = path.join(os.tmpdir(), `rec-trace-${Date.now()}.mjs`);
fs.writeFileSync(tmp, patched, 'utf8');

const R = await import(pathToFileURL(tmp).href);
const assets = R.loadAssets('E:/Code/dsh-presidio-preset/packages/core');
const recs = R.getChineseRecognizers(assets);
const rec = recs.find((r) => r.name === 'ChinesePersonRecognizer');
const text = '欧阳修';
console.log('结果:', JSON.stringify(rec.entities(text).map((r) => text.slice(r.start, r.end))));
fs.rmSync(tmp, { force: true });
