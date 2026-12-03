// 打包产物完整性检查。
// 为什么需要：asar 里的内容不打开看一眼是不知道的——曾经打过一版
// core 只剩 assets、没有 src 的包，运行到第一次脱敏才崩。
//
// 用法: node packages/gui/scripts/verify-dist.mjs [dist 目录]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 从仓库根解析 @electron/asar（它随 electron-builder 装在根 node_modules）
const repoRequire = createRequire(path.resolve(HERE, '..', '..', '..', 'package.json'));

function main() {
  const guiDir = path.resolve(HERE, '..');
  const distDir = path.resolve(guiDir, process.argv[2] || 'dist');
  const asarPath = path.join(distDir, 'win-unpacked', 'resources', 'app.asar');
  if (!fs.existsSync(asarPath)) {
    console.error(`找不到 ${asarPath}，先跑 npm run dist:dir`);
    process.exit(1);
  }
  const asar = repoRequire('@electron/asar');
  // listPackage 返回的条目形如 `\node_modules\@dsh-pii\core\src\index.mjs`：
  // 反斜杠分隔且带前导分隔符，统一成 `node_modules/@dsh-pii/core/src/index.mjs`
  const files = asar.listPackage(asarPath)
    .map((f) => f.split(path.sep).join('/').replace(/^\/+/, ''));

  const must = [
    'node_modules/@dsh-pii/core/src/index.mjs',
    'node_modules/@dsh-pii/core/src/engine.mjs',
    'node_modules/@dsh-pii/core/src/recognizers.mjs',
    'node_modules/@dsh-pii/core/src/documents/ooxml.mjs',
    'node_modules/@dsh-pii/core/src/mapping.mjs',
    'node_modules/@dsh-pii/core/assets/surnames.txt',
    'src/main/index.cjs',
    'src/main/preload.cjs',
    'src/renderer/index.html',
    'src/renderer/app.mjs',
  ];
  let bad = 0;
  for (const m of must) {
    const ok = files.includes(m);
    if (!ok) bad++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${m}`);
  }

  // worker 必须解包（worker_threads 不能从 asar 内加载）
  const unpacked = path.join(distDir, 'win-unpacked', 'resources', 'app.asar.unpacked', 'src', 'main', 'worker.cjs');
  const workerOk = fs.existsSync(unpacked);
  if (!workerOk) bad++;
  console.log(`${workerOk ? 'PASS' : 'FAIL'} worker.cjs 已解包到 app.asar.unpacked`);

  // extraResources 里的 core 副本
  const extraCore = path.join(distDir, 'win-unpacked', 'resources', 'core', 'src', 'index.mjs');
  const extraOk = fs.existsSync(extraCore);
  if (!extraOk) bad++;
  console.log(`${extraOk ? 'PASS' : 'FAIL'} resources/core/src/index.mjs（extraResources）`);

  // 不得夹带映射库或明文钥匙
  const leak = files.filter((f) => f.includes('.pii-mappings') || f.endsWith('.mapping.csv'));
  const leakOk = leak.length === 0;
  if (!leakOk) bad++;
  console.log(`${leakOk ? 'PASS' : 'FAIL'} 产物不含映射库/映射 CSV${leak.length ? `：${leak.slice(0, 3)}` : ''}`);

  console.log(`\n${bad === 0 ? 'DIST_VERIFY_PASS' : `DIST_VERIFY_FAIL (${bad} 项)`}`);
  process.exit(bad === 0 ? 0 : 1);
}

main();
