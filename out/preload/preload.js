"use strict";
const electron = require("electron");
electron.contextBridge.exposeInMainWorld("electronAPI", {
  getStorageInfo: () => electron.ipcRenderer.invoke("storage:info"),
  openDataDirectory: () => electron.ipcRenderer.invoke("storage:open-directory"),
  // Scan
  startScan: (root, type) => electron.ipcRenderer.invoke("scan:start", { root, type }),
  cancelScan: () => electron.ipcRenderer.send("scan:cancel"),
  deleteRoot: (root) => electron.ipcRenderer.invoke("scan:delete-root", root),
  onProgress: (cb) => {
    const handler = (_, data) => cb(data);
    electron.ipcRenderer.on("scan:progress", handler);
    return () => electron.ipcRenderer.off("scan:progress", handler);
  },
  // Search
  search: (term, limit, offset, type) => electron.ipcRenderer.invoke("search:query", { term, limit, offset, type }),
  // Dialog / Shell
  selectFolder: () => electron.ipcRenderer.invoke("dialog:select-folder"),
  openInExplorer: (filePath) => electron.ipcRenderer.invoke("shell:open-path", filePath)
});
