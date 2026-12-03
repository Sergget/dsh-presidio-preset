// 主进程：窗口管理 + IPC 任务调度。
//
// 设计要点：
//   1. 批量任务跑在 worker_threads，主进程只做 UI，避免界面冻结
//   2. 平台能力全部复用 @dsh-pii/core 与自身文档层，不重复实现识别或解析
//   3. 只读格式（.pdf/.doc/.xls）在 UI 上标注「仅检测」，不承诺回写
//   4. 预览只下发掩码值，完整 PII 绝不出现在界面上
//
// 为什么用 CommonJS：本机环境只能用 Electron 22（新版 Chromium 在此
// Windows 11 IoT LTSC 上初始化即段错误，见 LAUNCH-NOTES.md），
// 而 Electron 22 不支持 ESM 主进程。渲染层仍是 ESM，不受影响。

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 760,
    minHeight: 560,
    title: 'PII 脱敏工具',
    webPreferences: {
      // 渲染进程不直接用 Node 能力，一律走 IPC，收窄攻击面
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // preload 加载失败是静默的：渲染层拿不到 window.api，所有按钮都无响应，
  // 但控制台不一定有提示。这里显式记录，避免再出现"点了没反应"却查不到原因。
  const preloadPath = path.join(HERE, 'preload.cjs');
  if (!fs.existsSync(preloadPath)) {
    console.error(`[pii-gui] preload 不存在: ${preloadPath}`);
  }
  mainWindow.webContents.on('preload-error', (_e, p, err) => {
    console.error(`[pii-gui] preload 加载失败 ${p}: ${err.message}`);
  });

  mainWindow.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Windows 下关窗即退出
  if (process.platform !== 'darwin') app.quit();
});

// ── IPC ─────────────────────────────────────────────────────────────────────

/** 选择文件（可多选）。 */
ipcMain.handle('dialog:openFiles', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择要脱敏的文件',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '常用文档', extensions: ['txt', 'md', 'csv', 'json', 'xml', 'html', 'eml', 'rtf', 'docx', 'xlsx', 'pptx'] },
      { name: '只读检测', extensions: ['pdf', 'doc', 'xls'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  return r.canceled ? [] : r.filePaths;
});

/** 选择文件夹。 */
ipcMain.handle('dialog:openFolder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择要处理的文件夹',
    properties: ['openDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

/** 选择输出目录。 */
ipcMain.handle('dialog:chooseOutput', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择输出目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

/** 选择映射来源（CLI --mapping 对齐）：映射 .csv 文件或 .pii-mappings 目录。 */
ipcMain.handle('dialog:chooseMapping', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择映射来源（.mapping.csv 文件或 .pii-mappings 目录）',
    properties: ['openFile', 'openDirectory'],
    filters: [{ name: '映射文件/目录', extensions: ['csv'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

/** 选择自定义规则文件（CLI --rules 对齐）：JSON 正则规则。 */
ipcMain.handle('dialog:chooseRulesFile', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择自定义规则文件（JSON）',
    properties: ['openFile'],
    filters: [{ name: 'JSON 规则', extensions: ['json'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

/** 在资源管理器中打开目录。 */
ipcMain.handle('shell:openPath', async (_evt, target) => {
  if (typeof target !== 'string' || !target) return false;
  // 只允许打开存在的目录，避免被诱导执行任意路径
  if (!fs.existsSync(target)) return false;
  await shell.openPath(target);
  return true;
});

/**
 * 启动批量任务。实际工作交给 worker，进度通过同一个 channel 回传。
 * @param {'redact'|'scan'|'restore'} mode
 * @param {{files: string[], outDir: string|null, whitelist: string[], mappingSource?: string|null, rulesFile?: string|null, passphrase?: string|null}} payload
 */
ipcMain.handle('task:start', async (evt, mode, payload) => {
  // 渲染进程传来的 mode 不做白名单校验就会直接进 workerData——
  // 拼错或被注入一个陌生值只会得到「不支持的格式 」这类费解报错。
  if (!['redact', 'scan', 'restore'].includes(mode)) {
    throw new Error(`未知任务模式: ${String(mode)}`);
  }
  const { Worker } = require('node:worker_threads');
  // worker 必须从真实文件系统加载：worker_threads 无法从 asar 归档内启动脚本。
  // electron-builder 已把 worker.cjs 配进 asarUnpack，路径变成
  // app.asar.unpacked/…；开发模式下没有这个目录，需回退到原路径。
  const packedWorker = path.join(HERE, 'worker.cjs');
  const unpackedWorker = packedWorker.replace(
    `${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`,
  );
  const workerPath = fs.existsSync(unpackedWorker) ? unpackedWorker : packedWorker;
  const worker = new Worker(workerPath, {
    workerData: { mode, ...payload },
  });

  worker.on('message', (msg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('task:progress', msg);
    }
  });
  worker.on('error', (err) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('task:error', { message: err.message });
    }
  });
  worker.on('exit', (code) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('task:done', { code });
    }
  });

  return { started: true };
});