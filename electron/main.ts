import { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } from 'electron';
import path from 'node:path';
import * as dataStore from './storage';
import { getDataPath } from './storage-path';
import { LibraryService } from './library-service';
import { ConfigStore } from './config';
import { LLMService } from './llm';
import { object, positiveId } from './validation';
import type { SearchQuery } from './storage-types';
let mainWindow: BrowserWindow | null = null;
let config: ConfigStore;
let llm: LLMService;
let initializationError = '';
let quitting = false;
const service = new LibraryService(p => shell.trashItem(p), task => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('task:progress', task);
});

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1050,
    minHeight: 650,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({
    action: 'deny'
  }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  if (process.env.NODE_ENV === 'development' && process.env.ELECTRON_RENDERER_URL) mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);else mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
}

const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  void app.whenReady().then(async () => {
    try {
      const dataPath = getDataPath({
        packaged: app.isPackaged,
        executablePath: process.execPath,
        appPath: app.getAppPath(),
        portableDirectory: process.env.PORTABLE_EXECUTABLE_DIR
      });
      await dataStore.initialize(dataPath);
      config = new ConfigStore(path.join(path.dirname(path.dirname(dataPath)), 'config.json'), {
        isEncryptionAvailable: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
        encryptString: value => safeStorage.encryptString(value),
        decryptString: value => safeStorage.decryptString(value)
      });
      await config.load();
      service.currentLibraryId = config.currentLibraryId;
      llm = new LLMService(config);
      await service.recover();
    } catch (e) {
      initializationError = (e as Error).message;
    }
    createWindow();
    app.on('activate', () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  });
}
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  llm?.cancelAll();
  void service.waitForIdle().then(() => dataStore.close()).catch(error => console.error('关闭本地 JSONL 存储失败', error)).finally(() => app.quit());
});

function trusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('不可信的请求来源');
}

function handle(channel: string, callback: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    trusted(event);
    if (quitting) throw new Error('应用正在退出');
    if (initializationError && channel !== 'library:snapshot' && channel !== 'storage:open-directory') throw new Error(initializationError);
    return callback(...args);
  });
}

handle('library:snapshot', async () => ({
  ...(await service.snapshot()),
  error: initializationError || undefined
}));
handle('library:create', async (root, name) => {
  const l = await service.createLibrary(root, name);
  await config.setCurrentLibrary(l.id);
  return l;
});
handle('library:switch', async id => {
  await service.switchLibrary(id);
  await config.setCurrentLibrary(id);
});
handle('category:add', (id, name) => service.addCategory(id, name));
handle('dialog:folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
});
handle('dialog:files', async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openFile', 'multiSelections']
  });
  return result.canceled ? [] : result.filePaths;
});
handle('import:prepare', (id, paths) => service.prepare(id, paths));
handle('import:commit', (taskId, id, source, categoryId, metadata, options) => service.importFile(id, source, categoryId, metadata, taskId, options));
handle('task:retry', id => service.recover(id));
handle('asset:search', (query: SearchQuery) => {
  if (!object(query)) throw new Error('搜索参数无效');
  for (const key of ['term', 'category', 'company']) if (query[key] !== undefined && typeof query[key] !== 'string') throw new Error('搜索字段必须是文本');
  if (query.regex !== undefined && typeof query.regex !== 'boolean') throw new Error('正则选项无效');
  if (query.libraryId !== undefined) positiveId(query.libraryId);
  for (const key of ['limit', 'offset']) if (query[key] !== undefined && (!Number.isSafeInteger(query[key]) || Number(query[key]) < 0)) throw new Error('分页参数无效');
  return dataStore.request({
    operation: 'search',
    query
  });
});
handle('asset:companies', () => dataStore.request({
  operation: 'companies'
}));
handle('asset:detail', id => service.asset(id));
handle('asset:edit', (id, value) => service.edit(id, value));
handle('asset:relocate', (taskId, id, categoryId, name) => service.relocate(id, categoryId, name, taskId));
handle('asset:delete', id => service.delete(id));
handle('asset:open', async id => {
  const error = await shell.openPath(await service.pathForAsset(id));
  if (error) throw new Error('打开文件失败：' + error);
});
handle('asset:locate', async id => {
  shell.showItemInFolder(await service.pathForAsset(id));
});
handle('asset:file-open', async id => {
  const error = await shell.openPath(await service.pathForIndexedFile(id));
  if (error) throw new Error('打开内部文件失败：' + error);
});
handle('asset:file-locate', async id => shell.showItemInFolder(await service.pathForIndexedFile(id)));
handle('asset:files', async (assetId, term, limit, offset, regex = false) => {
  const a = await service.asset(assetId);
  if (a.kind !== 'directory') throw new Error('只能查询文件夹内部文件');
  if (typeof term !== 'string' || typeof regex !== 'boolean' || !Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('文件索引查询参数无效');
  return dataStore.request({
    operation: 'indexedFiles',
    regex,
    assetId: positiveId(assetId),
    term,
    limit,
    offset
  });
});
handle('asset:reindex', id => service.refreshFolderIndex(id));
handle('legacy:search', (term, limit, offset) => {
  if (typeof term !== 'string' || !Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('旧索引查询参数无效');
  return dataStore.request({
    operation: 'legacy',
    term,
    limit,
    offset
  });
});
handle('llm:config', () => config.info());
handle('llm:save', settings => config.update(settings));
handle('llm:analyze', (id, rawText, fileName, categories) => llm.analyze(id, rawText, fileName, categories));
handle('storage:open-directory', async () => {
  const info = await dataStore.getStorageInfo();
  const error = await shell.openPath(path.dirname(info.dataPath));
  if (error) throw new Error(error);
});
ipcMain.on('task:cancel', (event, id) => {
  trusted(event);
  service.cancel(id);
});
ipcMain.on('llm:cancel', (event, id) => {
  trusted(event);
  llm?.cancel(id);
});
