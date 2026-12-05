import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron'
import path from 'path'
import * as db from './db'
import { scanDirectory, type CancelToken } from './scanner'
import { getDatabasePath } from './storage-path'

let mainWindow: BrowserWindow | null = null
let cancelToken: CancelToken = { cancelled: false }
let activeScan: Promise<unknown> | null = null
let quitting = false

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
  try {
    await db.initialize(getDatabasePath({
      packaged: app.isPackaged,
      executablePath: process.execPath,
      appPath: app.getAppPath(),
      portableDirectory: process.env.PORTABLE_EXECUTABLE_DIR
    }))
  } catch {
    // The storage page and search/scan handlers expose the initialization error.
  }

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', event => {
  if (quitting) return
  event.preventDefault()
  quitting = true
  cancelToken.cancelled = true
  void (async () => {
    try {
      await activeScan?.catch(() => {})
      await db.close()
    } finally {
      app.quit()
    }
  })().catch(error => console.error('关闭本地存储失败', error))
})

ipcMain.handle('storage:info', () => db.getStorageInfo())
ipcMain.handle('storage:open-directory', async () => {
  const info = await db.getStorageInfo()
  const error = await shell.openPath(path.dirname(info.dbPath))
  if (error) throw new Error(error)
})

// Scan handlers
ipcMain.handle('scan:start', async (event, { root, type }: { root: string; type: string }) => {
  if (quitting || activeScan) return { ok: false, error: '已有扫描正在进行，请等待扫描结束' }
  const info = await db.getStorageInfo()
  if (!info.ready) return { ok: false, error: info.error }
  if (quitting || activeScan) return { ok: false, error: '已有扫描正在进行，请等待扫描结束' }
  cancelToken = { cancelled: false }
  try {
    const scan = scanDirectory(
      path.resolve(root),
      (progress) => {
        if (!event.sender.isDestroyed()) event.sender.send('scan:progress', progress)
      },
      cancelToken,
      type
    )
    activeScan = scan
    const result = await scan
    return { ok: true, ...result }
  } catch (err: unknown) {
    return { ok: false, error: (err as Error).message }
  } finally {
    activeScan = null
  }
})

ipcMain.on('scan:cancel', () => {
  cancelToken.cancelled = true
})

ipcMain.handle('scan:delete-root', async (_, root: string) => {
  if (activeScan) throw new Error('请等待扫描结束后再清除记录')
  const count = await db.deleteByRoot(path.resolve(root))
  return { deletedCount: count }
})

// Search handler
ipcMain.handle(
  'search:query',
  async (_, { term, limit, offset, type }: { term: string; limit: number; offset: number; type?: string }) => {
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
