// 打包前把 @dsh-pii/core 复制进 GUI 包内。
//
// 为什么需要这一步：@dsh-pii/core 是 workspace 包（`"@dsh-pii/core": "*"`），
// npm 会把它做成指向仓库根的符号链接。electron-builder 打 asar 时不跟随
// workspace 链接，结果产物里根本没有 core，运行时会报 MODULE_NOT_FOUND。
//
// 与其在 electron-builder 配置里堆 extraResources/files 规则，不如显式复制：
// 目标明确、产物里能看到 core/，出问题一眼查得出。
//
// 复制后 GUI 用 `require('./core/...')` 之外的路径不变——仍然 `import('@dsh-pii/core')`，
// 因为 node_modules/@dsh-pii/core 在打包时指向这份拷贝（见下面 link 步骤）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GUI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(GUI, '..', '..');
const CORE_SRC = path.join(REPO, 'packages', 'core');
const DEST = path.join(GUI, 'vendor', 'core');

/** 递归复制（含二进制），core 只含源码与资源，体量很小 */
function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isSymbolicLink()) fs.copyFileSync(fs.realpathSync(s), d);
    else fs.copyFileSync(s, d);
  }
}

// 只带运行必需的部分：源码、资源词表、规则库、包元信息。
// 不带 node_modules（core 只依赖 fflate，GUI 自己已有一份）和测试夹具。
const KEEP = ['src', 'assets', 'rule_libraries', 'package.json'];

fs.rmSync(DEST, { recursive: true, force: true });
fs.mkdirSync(DEST, { recursive: true });
for (const name of KEEP) {
  const s = path.join(CORE_SRC, name);
  if (!fs.existsSync(s)) {
    console.error(`[stage-runtime] 缺少 ${name}，打包会失败`);
    process.exit(1);
  }
  const st = fs.statSync(s);
  if (st.isDirectory()) copyDir(s, path.join(DEST, name));
  else fs.copyFileSync(s, path.join(DEST, name));
}

// core 的 package.json 里 "private": true 会让 electron-builder 的依赖解析跳过它，
// 这里改写成可随包分发的形态（只影响拷贝，不动仓库原件）。
const pkgPath = path.join(DEST, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.private = false;
// 打包后由 electron-builder 装进 asar 的 node_modules，依赖已由 GUI 侧提供
pkg.dependencies = {};
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

// 布置 node_modules/@dsh-pii/core，供 electron-builder 收进 asar。
//
// 注意：electron-builder 打包前会重新解析依赖树，把 workspace 链接删掉重建。
// 曾在实测中看到它把这里清空，导致 asar 里 core 只剩 assets 没有 src。
// 因此 electron-builder.yml 里额外用 extraResources 把 vendor/core 再放一份，
// 两条路都通：asar 内能 require 到，asar 外也有一份可查的副本。
const nmDir = path.join(GUI, 'node_modules', '@dsh-pii');
const nmCore = path.join(nmDir, 'core');
try {
  fs.mkdirSync(nmDir, { recursive: true });
  const st = fs.existsSync(nmCore) ? fs.lstatSync(nmCore) : null;
  if (st && st.isSymbolicLink()) fs.unlinkSync(nmCore);
  else if (st) fs.rmSync(nmCore, { recursive: true, force: true });
  fs.cpSync(DEST, nmCore, { recursive: true });
  console.log(`[stage-runtime] core 已复制到 ${path.relative(REPO, nmCore)}`);
} catch (e) {
  // 复制失败不能静默——否则打包"成功"但产物起不来
  console.error(`[stage-runtime] 无法布置 node_modules 下的 core: ${e.message}`);
  process.exit(1);
}

// 自检：核心源码必须在，否则打出来的包会在第一次脱敏时崩掉
const must = ['src/index.mjs', 'src/engine.mjs', 'src/recognizers.mjs', 'src/documents/ooxml.mjs'];
const missing = must.filter((f) => !fs.existsSync(path.join(nmCore, f)));
if (missing.length) {
  console.error(`[stage-runtime] 复制后缺少关键文件：${missing.join(', ')}`);
  process.exit(1);
}

console.log(`[stage-runtime] ${KEEP.join(' / ')} → ${path.relative(REPO, DEST)}`);
