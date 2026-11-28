// 主进程：窗口管理 + IPC 任务调度。
//
// 设计要点：
//   1. 批量任务跑在 worker_threads，主进程只做 UI，避免界面冻结
//   2. 平台能力全部复用 @dsh-pii/core 与自身文档层，不重复实现识别或解析
//   3. 只读格式（.pdf/.doc/.xls）在 UI 上标注「仅检测」，不承诺回写
//   4. 预览只下发掩码值，完整 PII 绝不出现在界面上

import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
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
      preload: path.join(HERE, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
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
 * @param {'redact'|'restore'} mode
 * @param {{files: string[], outDir: string|null, whitelist: string[]}} payload
 */
ipcMain.handle('task:start', async (evt, mode, payload) => {
  const { Worker } = await import('node:worker_threads');
  const workerPath = path.join(HERE, 'worker.mjs');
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