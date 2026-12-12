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
  if (mainWindow && !mainWindow.isDestroyed()) {mainWindow.webContents.send('task:progress', task);}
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
  if (process.env.NODE_ENV === 'development' && process.env.ELECTRON_RENDERER_URL) {mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);}else {mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));}
}

const locked = app.requestSingleInstanceLock();
if (!locked) {app.quit();}else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {mainWindow.restore();}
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
      if (!BrowserWindow.getAllWindows().length) {createWindow();}
    });
  });
}
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {app.quit();}
});
app.on('before-quit', event => {
  if (quitting) {return;}
  event.preventDefault();
  quitting = true;
  llm?.cancelAll();
  void service.waitForIdle().then(() => dataStore.close()).catch(error => console.error('关闭本地 JSONL 存储失败', error)).finally(() => app.quit());
});

function trusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {throw new Error('不可信的请求来源');}
}

function handle(channel: string, callback: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    trusted(event);
    if (quitting) {throw new Error('应用正在退出');}
    if (initializationError && channel !== 'library:snapshot' && channel !== 'storage:open-directory') {throw new Error(initializationError);}
    return callback(...args);
  });
}

// 注册资料库快照、创建和切换请求，并同步当前资料库配置。
function registerLibraryHandlers(): void {
  // 快照入口保留初始化错误，供界面展示存储状态。
  handle('library:snapshot',
    // 返回资料库快照和主进程初始化错误。
    async () => {
      // 读取当前业务快照，再附加主进程初始化结果。
      return { ...(await service.snapshot()), error: initializationError || undefined };
    });
  // 创建或切换资料库后持久化选择，便于下次启动恢复。
  handle('library:create',
    // 创建资料库并保存当前资料库 ID。
    async (root, name) => {
      // 业务创建成功后才更新配置。
      const library = await service.createLibrary(root, name);
      await config.setCurrentLibrary(library.id);
      // 返回已创建或已登记的资料库。
      return library;
    });
  handle('library:switch',
    // 切换当前资料库并保存选择。
    async id => {
      // 校验并切换成功后同步配置，避免保存无效选择。
      await service.switchLibrary(id);
      await config.setCurrentLibrary(id);
    });
}

// 注册分类管理请求。
function registerCategoryHandlers(): void {
  // 分类创建由业务层校验资料库归属和名称。
  handle('category:add',
    // 在指定资料库中新增分类。
    (id, name) => {
      // 返回业务层创建的分类记录。
      return service.addCategory(id, name);
    });
}

// 注册系统文件和文件夹选择对话框请求。
function registerDialogHandlers(): void {
  // 文件夹单选，取消时返回空值。
  handle('dialog:folder',
    // 打开文件夹选择框并返回选中目录。
    async () => {
      // 将系统对话框关联到主窗口。
      const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] });
      // 取消选择不向导入队列添加路径。
      return result.canceled ? null : result.filePaths[0];
    });
  // 普通文件支持多选，取消时返回空列表。
  handle('dialog:files',
    // 打开文件多选框并返回选中的文件路径。
    async () => {
      // 使用系统多选文件对话框获取来源。
      const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile', 'multiSelections'] });
      // 统一返回列表，便于界面直接加入队列。
      return result.canceled ? [] : result.filePaths;
    });
}

// 注册导入队列准备与导入提交请求。
function registerImportHandlers(): void {
  // 准备阶段检查来源，确认提交后才执行文件移动或文件夹扫描。
  handle('import:prepare',
    // 准备指定资料库的导入来源。
    (id, paths) => {
      // 返回去重后的队列信息和已有资料记录。
      return service.prepare(id, paths);
    });
  handle('import:commit',
    // 按来源类型提交普通文件移动或文件夹原地索引。
    (taskId, id, source, categoryId, metadata, options) => {
      // 将界面任务 ID 和索引选项交给业务层，保持进度关联。
      return service.importFile(id, source, categoryId, metadata, taskId, options);
    });
}

// 注册文件任务重试和取消事件。
function registerTaskHandlers(): void {
  // 重试使用请求响应通道，取消使用单向事件。
  handle('task:retry',
    // 恢复指定未完成任务。
    id => {
      // 业务层按持久化任务状态恢复操作。
      return service.recover(id);
    });
  ipcMain.on('task:cancel',
    // 校验事件来源后取消当前指定任务。
    (event, id) => {
      // 单向事件也必须来自受信任的主窗口。
      trusted(event);
      // 业务层在扫描或文件操作的关键节点响应取消。
      service.cancel(id);
    });
}

// 注册资料搜索、信息修改、文件打开和内部索引管理请求。
function registerAssetHandlers(): void {
  // 搜索请求先校验筛选与分页参数，再交给存储工作线程。
  handle('asset:search',
    // 校验搜索条件并查询匹配资料。
    (query: SearchQuery) => {
      // 拒绝格式错误的搜索字段和正则选项。
      if (!object(query)) {throw new Error('搜索参数无效');}
      for (const key of ['term', 'category', 'company']) {if (query[key] !== undefined && typeof query[key] !== 'string') {throw new Error('搜索字段必须是文本');}}
      if (query.regex !== undefined && typeof query.regex !== 'boolean') {throw new Error('正则选项无效');}
      // 校验资料库 ID 和非负整数分页参数。
      if (query.libraryId !== undefined) {positiveId(query.libraryId);}
      for (const key of ['limit', 'offset']) {if (query[key] !== undefined && (!Number.isSafeInteger(query[key]) || Number(query[key]) < 0)) {throw new Error('分页参数无效');}}
      // 返回跨资料库搜索结果。
      return dataStore.request({ operation: 'search', query });
    });
  // 资料信息读写统一经过业务层或存储层。
  handle('asset:add-record',
    // 保存当前资料库中的历史文件名记录。
    (libraryId, categoryId, fileName) => {
      // 由业务层串行提交记录，并由存储层校验输入及归属。
      return service.addRecord(libraryId, categoryId, fileName);
    });
  handle('asset:companies',
    // 获取公司筛选列表。
    () => {
      // 返回存储中的去重公司名称。
      return dataStore.request({ operation: 'companies' });
    });
  handle('asset:detail',
    // 获取指定资料的完整信息。
    id => {
      // 业务层校验资料 ID 并返回详情。
      return service.asset(id);
    });
  handle('asset:edit',
    // 保存资料元信息。
    (id, value) => {
      // 校验并持久化用户填写的资料信息。
      return service.edit(id, value);
    });
  handle('asset:relocate',
    // 更新显示名称和分类，普通文件按需移动。
    (taskId, id, categoryId, name) => {
      // 文件夹只更新原地索引记录，移动任务 ID 保持与界面一致。
      return service.relocate(id, categoryId, name, taskId);
    });
  handle('asset:delete',
    // 删除普通文件或移除文件夹索引。
    id => {
      // 按资料类型选择系统回收站或仅移除索引。
      return service.delete(id);
    });
  // 打开与定位使用业务层校验后的实际路径。
  handle('asset:open',
    // 使用系统默认程序打开资料文件或文件夹。
    async id => {
      // 解析有效路径后交给系统打开。
      const error = await shell.openPath(await service.pathForAsset(id));
      // 系统返回失败原因时通知界面。
      if (error) {throw new Error('打开文件失败：' + error);}
    });
  handle('asset:locate',
    // 在资源管理器或 Finder 中定位资料。
    async id => {
      // 先核验资料路径，避免定位到失效或重定向的位置。
      shell.showItemInFolder(await service.pathForAsset(id));
    });
  handle('asset:file-open',
    // 使用默认程序打开文件夹索引中的内部文件。
    async id => {
      // 校验内部文件路径后交给系统打开。
      const error = await shell.openPath(await service.pathForIndexedFile(id));
      // 将系统打开错误转为界面可见异常。
      if (error) {throw new Error('打开内部文件失败：' + error);}
    });
  handle('asset:file-locate',
    // 在系统文件管理器中定位内部索引文件。
    async id => {
      // 先验证内部文件仍存在且路径未被重定向。
      return shell.showItemInFolder(await service.pathForIndexedFile(id));
    });
  // 文件夹内部索引支持独立搜索与重新扫描。
  handle('asset:files',
    // 查询指定文件夹的内部索引并返回分页结果。
    async (assetId, term, limit, offset, regex = false) => {
      // 查询前确认资料为文件夹并校验筛选及分页参数。
      const asset = await service.asset(assetId);
      if (asset.kind !== 'directory') {throw new Error('只能查询文件夹内部文件');}
      if (typeof term !== 'string' || typeof regex !== 'boolean' || !Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || offset < 0) {throw new Error('文件索引查询参数无效');}
      // 返回存储层的内部文件分页结果。
      return dataStore.request({ operation: 'indexedFiles', regex, assetId: positiveId(assetId), term, limit, offset });
    });
  handle('asset:reindex',
    // 重新扫描文件夹并更新内部文件索引。
    id => {
      // 业务层扫描原目录，成功后原子替换旧索引。
      return service.refreshFolderIndex(id);
    });
}

// 注册只读旧索引查询请求。
function registerLegacyHandlers(): void {
  // 旧索引只提供搜索，不改变现有记录。
  handle('legacy:search',
    // 校验搜索参数并分页查询旧索引。
    (term, limit, offset) => {
      // 拒绝无效关键词和分页参数。
      if (typeof term !== 'string' || !Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || offset < 0) {throw new Error('旧索引查询参数无效');}
      // 返回旧索引的只读搜索结果。
      return dataStore.request({ operation: 'legacy', term, limit, offset });
    });
}

// 注册模型配置、信息分析和分析取消事件。
function registerLlmHandlers(): void {
  // 模型配置和分析通过请求响应通道返回结果。
  handle('llm:config',
    // 获取可展示的模型配置。
    () => {
      // 返回配置摘要，避免暴露明文密钥。
      return config.info();
    });
  handle('llm:save',
    // 保存模型设置。
    settings => {
      // 由配置服务校验并保存模型和密钥设置。
      return config.update(settings);
    });
  handle('llm:analyze',
    // 分析用户提供的文本并生成资料信息建议。
    (id, rawText, fileName, categories) => {
      // 将分析 ID 与输入交给模型服务，供后续取消关联。
      return llm.analyze(id, rawText, fileName, categories);
    });
  // 取消分析属于同一模型业务组，单向事件也校验来源。
  ipcMain.on('llm:cancel',
    // 校验事件来源后取消指定模型分析。
    (event, id) => {
      // 只接收受信任主窗口发送的取消事件。
      trusted(event);
      // 模型服务尚未初始化时无需取消。
      llm?.cancel(id);
    });
}

// 注册本地存储目录定位请求。
function registerStorageHandlers(): void {
  // 存储初始化失败时仍允许打开数据目录检查文件。
  handle('storage:open-directory',
    // 打开当前 JSONL 数据所在目录。
    async () => {
      // 使用存储服务报告的实际数据位置。
      const info = await dataStore.getStorageInfo();
      const error = await shell.openPath(path.dirname(info.dataPath));
      // 系统无法打开目录时将原因传回界面。
      if (error) {throw new Error(error);}
    });
}

// 按 IPC 通道前缀集中注册各业务组。
function registerIpcHandlers(): void {
  // 每个业务组只注册一次，统一使用现有的请求来源与状态校验。
  registerLibraryHandlers();
  registerCategoryHandlers();
  registerDialogHandlers();
  registerImportHandlers();
  registerTaskHandlers();
  registerAssetHandlers();
  registerLegacyHandlers();
  registerLlmHandlers();
  registerStorageHandlers();
}

registerIpcHandlers();
