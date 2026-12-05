import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('electronAPI', {
  // DB
  testConnection: (config: unknown) => ipcRenderer.invoke('db:test-connection', config),
  saveConfig: (config: unknown) => ipcRenderer.invoke('db:save-config', config),
  getConfig: () => ipcRenderer.invoke('db:get-config'),
  getDbStatus: () => ipcRenderer.invoke('db:status'),

  // Scan
  startScan: (root: string, type: string) => ipcRenderer.invoke('scan:start', { root, type }),
  cancelScan: () => ipcRenderer.send('scan:cancel'),
  deleteRoot: (root: string) => ipcRenderer.invoke('scan:delete-root', root),
  onProgress: (cb: (progress: unknown) => void) => {
    const handler = (_: Electron.IpcRendererEvent, data: unknown) => cb(data)
    ipcRenderer.on('scan:progress', handler)
    return () => ipcRenderer.off('scan:progress', handler)
  },

  // Search
  search: (term: string, limit: number, offset: number, type?: string) =>
    ipcRenderer.invoke('search:query', { term, limit, offset, type }),

  // Dialog / Shell
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  openInExplorer: (filePath: string) => ipcRenderer.invoke('shell:open-path', filePath)
})
