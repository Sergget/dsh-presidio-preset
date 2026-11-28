// preload：以最小白名单把主进程能力暴露给渲染进程。
// 渲染进程永远拿不到 fs / child_process / electron 本体。
import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('api', {
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  chooseOutput: () => ipcRenderer.invoke('dialog:chooseOutput'),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  startTask: (mode, payload) => ipcRenderer.invoke('task:start', mode, payload),
  // 拖拽落地时 File 对象不含真实路径（Electron 安全限制），
  // 必须经 webUtils.getPathForFile 取；拿不到返回空串，由 UI 回退到对话框。
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  onProgress: (cb) => ipcRenderer.on('task:progress', (_e, msg) => cb(msg)),
  onError: (cb) => ipcRenderer.on('task:error', (_e, msg) => cb(msg)),
  onDone: (cb) => ipcRenderer.on('task:done', (_e, msg) => cb(msg)),
});