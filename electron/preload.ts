import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { ElectronAPI } from '../src/types/ipc';
const api: ElectronAPI = {
  snapshot: () => ipcRenderer.invoke('library:snapshot'),
  createLibrary: (root, name) => ipcRenderer.invoke('library:create', root, name),
  switchLibrary: id => ipcRenderer.invoke('library:switch', id),
  addCategory: (id, name) => ipcRenderer.invoke('category:add', id, name),
  selectFolder: () => ipcRenderer.invoke('dialog:folder'),
  selectFiles: () => ipcRenderer.invoke('dialog:files'),
  pathForFile: file => webUtils.getPathForFile(file),
  prepareImport: (id, paths) => ipcRenderer.invoke('import:prepare', id, paths),
  importFile: (taskId, id, source, categoryId, metadata, options) => ipcRenderer.invoke('import:commit', taskId, id, source, categoryId, metadata, options),
  cancelTask: id => ipcRenderer.send('task:cancel', id),
  retryTask: id => ipcRenderer.invoke('task:retry', id),
  onTask: callback => {
    const handler = (_: Electron.IpcRendererEvent, task: Parameters<typeof callback>[0]) => callback(task);
    ipcRenderer.on('task:progress', handler);
    return () => ipcRenderer.off('task:progress', handler);
  },
  search: query => ipcRenderer.invoke('asset:search', query),
  companies: () => ipcRenderer.invoke('asset:companies'),
  asset: id => ipcRenderer.invoke('asset:detail', id),
  // 将历史文件名提交到主进程，保存为仅供搜索的本地记录。
  addRecord: (libraryId, categoryId, fileName) => {
    // 不调用文件选择器，直接传递记录归属和名称。
    return ipcRenderer.invoke('asset:add-record', libraryId, categoryId, fileName);
  },
  editAsset: (id, metadata) => ipcRenderer.invoke('asset:edit', id, metadata),
  relocate: (taskId, id, categoryId, name) => ipcRenderer.invoke('asset:relocate', taskId, id, categoryId, name),
  deleteAsset: id => ipcRenderer.invoke('asset:delete', id),
  openAsset: id => ipcRenderer.invoke('asset:open', id),
  locateAsset: id => ipcRenderer.invoke('asset:locate', id),
  openIndexedFile: id => ipcRenderer.invoke('asset:file-open', id),
  locateIndexedFile: id => ipcRenderer.invoke('asset:file-locate', id),
  indexedFiles: (assetId, term, limit, offset, regex) => ipcRenderer.invoke('asset:files', assetId, term, limit, offset, regex),
  refreshFolderIndex: id => ipcRenderer.invoke('asset:reindex', id),
  legacy: (term, limit, offset) => ipcRenderer.invoke('legacy:search', term, limit, offset),
  getLLMConfig: () => ipcRenderer.invoke('llm:config'),
  saveLLMConfig: settings => ipcRenderer.invoke('llm:save', settings),
  analyze: (id, rawText, fileName, categories) => ipcRenderer.invoke('llm:analyze', id, rawText, fileName, categories),
  cancelAnalysis: id => ipcRenderer.send('llm:cancel', id),
  openDataDirectory: () => ipcRenderer.invoke('storage:open-directory')
};
contextBridge.exposeInMainWorld('electronAPI', api);
