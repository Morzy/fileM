import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron'
import path from 'path'
import * as db from './db'
import * as configStore from './config-store'
import { scanDirectory, type CancelToken } from './scanner'

let mainWindow: BrowserWindow | null = null
let cancelToken: CancelToken = { cancelled: false }

const isDev = process.env['NODE_ENV'] === 'development'

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      sandbox: false,
      contextIsolation: true
    }
  })

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(async () => {
  const savedConfig = configStore.getDbConfig()
  if (savedConfig) {
    try {
      await db.createPool(savedConfig)
      await db.ensureSchema()
    } catch {
      // Silently ignore startup connection failure
    }
  }

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// DB handlers
ipcMain.handle('db:test-connection', async (_, config: configStore.DbConfig) => {
  await db.createPool(config)
  const result = await db.testConnection()
  await db.ensureSchema()
  return result
})

ipcMain.handle('db:save-config', async (_, config: configStore.DbConfig) => {
  configStore.saveDbConfig(config)
})

ipcMain.handle('db:get-config', () => configStore.getDbConfig())

ipcMain.handle('db:status', async () => {
  if (!db.isConnected()) return { connected: false }
  try {
    const r = await db.testConnection()
    return { connected: true, latencyMs: r.latencyMs }
  } catch {
    return { connected: false }
  }
})

// Scan handlers
ipcMain.handle('scan:start', async (event, { root, type }: { root: string; type: string }) => {
  if (!db.isConnected()) return { ok: false, error: '数据库未连接，请先在设置页面配置数据库' }
  cancelToken = { cancelled: false }
  try {
    const result = await scanDirectory(
      root,
      (progress) => event.sender.send('scan:progress', progress),
      cancelToken,
      type
    )
    return { ok: true, ...result }
  } catch (err: unknown) {
    return { ok: false, error: (err as Error).message }
  }
})

ipcMain.on('scan:cancel', () => {
  cancelToken.cancelled = true
})

ipcMain.handle('scan:delete-root', async (_, root: string) => {
  const count = await db.deleteByRoot(root)
  return { deletedCount: count }
})

// Search handler
ipcMain.handle(
  'search:query',
  async (_, { term, limit, offset, type }: { term: string; limit: number; offset: number; type?: string }) => {
    if (!db.isConnected()) return { rows: [], total: 0, error: 'No database connection' }
    if (!term.trim()) {
      const rows = await db.getRecentFiles(20, type)
      return { rows, total: rows.length }
    }
    return db.searchFiles(term, limit, offset, type)
  }
)

// Dialog handlers
ipcMain.handle('dialog:select-folder', async () => {
  if (!mainWindow) return null
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  })
  return result.canceled ? null : result.filePaths[0]
})

ipcMain.handle('shell:open-path', async (_, filePath: string) => {
  await shell.showItemInFolder(filePath)
})
