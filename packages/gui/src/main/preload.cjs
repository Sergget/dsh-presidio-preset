// preload：以最小白名单把主进程能力暴露给渲染进程。
// 渲染进程永远拿不到 fs / child_process / electron 本体。
//
// CommonJS：Electron 22 的主进程/preload 不支持 ESM（见 LAUNCH-NOTES.md）。
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 取拖拽文件的真实路径。两种 API 按版本择一：
//   - Electron 29+  : webUtils.getPathForFile(file)
//   - Electron 22-28: file.path（该字段在 32 才移除）
// 拿不到就返回空串，由渲染层回退到"选择文件"对话框。
function pathForFile(file) {
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      const p = webUtils.getPathForFile(file);
      if (p) return p;
    }
  } catch { /* 该版本无 webUtils，落到下面的兼容分支 */ }
  if (file && typeof file.path === 'string') return file.path;
  return '';
}

contextBridge.exposeInMainWorld('api', {
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  chooseOutput: () => ipcRenderer.invoke('dialog:chooseOutput'),
chooseMapping: () => ipcRenderer.invoke('dialog:chooseMapping'),
chooseRulesFile: () => ipcRenderer.invoke('dialog:chooseRulesFile'),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  startTask: (mode, payload) => ipcRenderer.invoke('task:start', mode, payload),
  pathForFile,
  onProgress: (cb) => ipcRenderer.on('task:progress', (_e, msg) => cb(msg)),
  onError: (cb) => ipcRenderer.on('task:error', (_e, msg) => cb(msg)),
  onDone: (cb) => ipcRenderer.on('task:done', (_e, msg) => cb(msg)),
});
