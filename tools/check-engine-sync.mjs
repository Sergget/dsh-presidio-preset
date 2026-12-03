// 引擎副本一致性校验 —— core 实现与插件内嵌副本必须逐字节一致（hooks.mjs 除外）。
//
// 背景：插件装进 <DSH_HOME> 后无法访问仓库的 packages/core/，必须自包含，
// 因此 plugins/dsh-presidio-pii/node_pii/ 保留了一份真实实现（不是薄壳）。
// 代价是同一份代码有两个来源，容易在改一侧时忘记另一侧。
//
// 用法：node tools/check-engine-sync.mjs        退出码 0=一致 1=有漂移
//      node tools/check-engine-sync.mjs --fix  用 core 覆盖插件副本（hooks.mjs 除外）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(REPO, 'packages', 'core', 'src');
const PLUGIN = path.join(REPO, 'plugins', 'dsh-presidio-pii', 'node_pii');
const FIX = process.argv.includes('--fix');

// hooks.mjs         ：默认路径解析必须按各自布局推断，天然不同。
// index.mjs         ：core 包的公共出口，插件按内部路径引用，不需要它。
// io.mjs            ：输出路径与展示工具，供 CLI/GUI 使用。
// mapping.mjs       ：映射库（文件/目录/批次集合），插件用 SQLite 存映射，不需要它。
// mapping-crypto.mjs：映射库加密，只服务于上面的 mapping.mjs，同样不需要进插件。
const SKIP = new Set(['hooks.mjs', 'index.mjs', 'io.mjs', 'mapping.mjs', 'mapping-crypto.mjs']);

function listMjs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort();
}

const coreFiles = listMjs(CORE);
const pluginFiles = listMjs(PLUGIN);
const problems = [];

for (const f of coreFiles) {
  if (SKIP.has(f)) continue;
  if (!pluginFiles.includes(f)) {
    problems.push(`插件缺少 ${f}`);
    continue;
  }
  const a = fs.readFileSync(path.join(CORE, f), 'utf8');
  const b = fs.readFileSync(path.join(PLUGIN, f), 'utf8');
  if (a === b) continue;
  if (FIX) {
    fs.writeFileSync(path.join(PLUGIN, f), a);
    console.log(`[fix] 已用 core 覆盖插件副本: ${f}`);
  } else {
    problems.push(`内容漂移 ${f}`);
  }
}

for (const f of pluginFiles) {
  if (SKIP.has(f)) continue;
  if (!coreFiles.includes(f)) problems.push(`插件多出 ${f}（core 无对应）`);
}

if (problems.length === 0) {
  console.log(`ENGINE_SYNC_PASS ${coreFiles.length - SKIP.size} 个模块一致（跳过 ${[...SKIP].join(',')}）`);
  process.exit(0);
}

console.error('ENGINE_SYNC_FAIL');
problems.forEach((p) => console.error(`  - ${p}`));
console.error('修法：把改动写进 packages/core/src/，再运行 node tools/check-engine-sync.mjs --fix');
process.exit(1);