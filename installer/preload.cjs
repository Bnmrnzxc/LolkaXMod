// preload.cjs — мост renderer <-> main. B2: детекция + операции патчинга
// (backend.mjs; мутации на Linux запускаются через pkexec в main-процессе).
// B3: meta (версия/папка), диалог выбора папки, targetDir/autoRepatch в опциях.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lolkaXMod', {
  detect: (opts) => ipcRenderer.invoke('detect', opts),
  meta: () => ipcRenderer.invoke('meta'),
  chooseDir: () => ipcRenderer.invoke('dialog:chooseDir'),
  status: (opts) => ipcRenderer.invoke('backend:status', opts),
  install: (opts) => ipcRenderer.invoke('backend:install', opts),
  uninstall: (opts) => ipcRenderer.invoke('backend:uninstall', opts),
  restore: (opts) => ipcRenderer.invoke('backend:restore', opts),
});