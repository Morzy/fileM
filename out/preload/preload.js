"use strict";
const electron = require("electron");
const api = {
  snapshot: () => electron.ipcRenderer.invoke("library:snapshot"),
  createLibrary: (root, name) => electron.ipcRenderer.invoke("library:create", root, name),
  switchLibrary: (id) => electron.ipcRenderer.invoke("library:switch", id),
  addCategory: (id, name) => electron.ipcRenderer.invoke("category:add", id, name),
  selectFolder: () => electron.ipcRenderer.invoke("dialog:folder"),
  selectFiles: () => electron.ipcRenderer.invoke("dialog:files"),
  pathForFile: (file) => electron.webUtils.getPathForFile(file),
  prepareImport: (id, paths) => electron.ipcRenderer.invoke("import:prepare", id, paths),
  importFile: (taskId, id, source, categoryId, metadata, options) => electron.ipcRenderer.invoke("import:commit", taskId, id, source, categoryId, metadata, options),
  cancelTask: (id) => electron.ipcRenderer.send("task:cancel", id),
  retryTask: (id) => electron.ipcRenderer.invoke("task:retry", id),
  onTask: (callback) => {
    const handler = (_, task) => callback(task);
    electron.ipcRenderer.on("task:progress", handler);
    return () => electron.ipcRenderer.off("task:progress", handler);
  },
  search: (query) => electron.ipcRenderer.invoke("asset:search", query),
  companies: () => electron.ipcRenderer.invoke("asset:companies"),
  asset: (id) => electron.ipcRenderer.invoke("asset:detail", id),
  editAsset: (id, metadata) => electron.ipcRenderer.invoke("asset:edit", id, metadata),
  relocate: (taskId, id, categoryId, name) => electron.ipcRenderer.invoke("asset:relocate", taskId, id, categoryId, name),
  deleteAsset: (id) => electron.ipcRenderer.invoke("asset:delete", id),
  openAsset: (id) => electron.ipcRenderer.invoke("asset:open", id),
  locateAsset: (id) => electron.ipcRenderer.invoke("asset:locate", id),
  openIndexedFile: (id) => electron.ipcRenderer.invoke("asset:file-open", id),
  locateIndexedFile: (id) => electron.ipcRenderer.invoke("asset:file-locate", id),
  indexedFiles: (assetId, term, limit, offset, regex) => electron.ipcRenderer.invoke("asset:files", assetId, term, limit, offset, regex),
  refreshFolderIndex: (id) => electron.ipcRenderer.invoke("asset:reindex", id),
  legacy: (term, limit, offset) => electron.ipcRenderer.invoke("legacy:search", term, limit, offset),
  getLLMConfig: () => electron.ipcRenderer.invoke("llm:config"),
  saveLLMConfig: (settings) => electron.ipcRenderer.invoke("llm:save", settings),
  analyze: (id, rawText, fileName, categories) => electron.ipcRenderer.invoke("llm:analyze", id, rawText, fileName, categories),
  cancelAnalysis: (id) => electron.ipcRenderer.send("llm:cancel", id),
  openDataDirectory: () => electron.ipcRenderer.invoke("storage:open-directory")
};
electron.contextBridge.exposeInMainWorld("electronAPI", api);
