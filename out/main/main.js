"use strict";
const electron = require("electron");
const path$1 = require("path");
const node_worker_threads = require("node:worker_threads");
const path = require("node:path");
const fs = require("fs");
function _interopNamespaceDefault(e) {
  const n = Object.create(null, { [Symbol.toStringTag]: { value: "Module" } });
  if (e) {
    for (const k in e) {
      if (k !== "default") {
        const d = Object.getOwnPropertyDescriptor(e, k);
        Object.defineProperty(n, k, d.get ? d : {
          enumerable: true,
          get: () => e[k]
        });
      }
    }
  }
  n.default = e;
  return Object.freeze(n);
}
const path__namespace = /* @__PURE__ */ _interopNamespaceDefault(path$1);
const fs__namespace = /* @__PURE__ */ _interopNamespaceDefault(fs);
function getWorkerPath(directory) {
  return path.join(directory, "db-worker.js").replace(
    path.sep + "app.asar" + path.sep,
    path.sep + "app.asar.unpacked" + path.sep
  );
}
function getDatabasePath(options) {
  const directory = options.packaged ? options.portableDirectory || path.dirname(options.executablePath) : options.appPath;
  return path.join(directory, "data", "files.sqlite");
}
let worker = null;
let ready = false;
let dbPath = "";
let lastError = "本地存储尚未初始化";
let nextId = 1;
const pending = /* @__PURE__ */ new Map();
function fail(error) {
  ready = false;
  lastError = error.message;
  for (const request2 of pending.values()) request2.reject(error);
  pending.clear();
}
async function initialize(filePath) {
  if (worker) throw new Error("本地存储已初始化");
  dbPath = filePath;
  const initialized = new Promise((resolve, reject) => {
    pending.set(0, { resolve: () => {
      ready = true;
      resolve();
    }, reject });
  });
  try {
    worker = new node_worker_threads.Worker(getWorkerPath(__dirname), { workerData: { dbPath } });
    worker.on("message", (response) => {
      const request2 = pending.get(response.id);
      if (!request2) return;
      pending.delete(response.id);
      if (response.error) {
        if (response.id === 0) lastError = response.error;
        request2.reject(new Error(response.error));
      } else {
        request2.resolve(response.result);
      }
    });
    worker.on("error", fail);
    worker.on("exit", () => {
      if (ready || pending.size) fail(new Error("本地存储进程已退出，请重新启动应用"));
      worker = null;
    });
  } catch (error) {
    fail(error);
  }
  await initialized;
}
function request(command) {
  if (!worker || !ready) return Promise.reject(new Error(lastError));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value), reject });
    try {
      worker.postMessage({ id, ...command });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}
async function getStorageInfo() {
  if (!ready) return { ready: false, dbPath, totalRecords: 0, error: lastError };
  try {
    return await request({ operation: "info" });
  } catch (error) {
    return { ready: false, dbPath, totalRecords: 0, error: error.message };
  }
}
function batchUpsertFiles(rows) {
  return request({ operation: "upsert", rows });
}
function searchFiles(term, limit, offset, type) {
  return request({ operation: "search", term, limit, offset, type });
}
function getRecentFiles(limit, type) {
  return request({ operation: "recent", limit, type });
}
function deleteByRoot(root) {
  return request({ operation: "deleteRoot", root });
}
async function close() {
  const currentWorker = worker;
  if (!currentWorker) return;
  try {
    if (ready) await request({ operation: "close" });
  } finally {
    ready = false;
    await currentWorker.terminate();
    worker = null;
  }
}
const BATCH_SIZE = 500;
const PROGRESS_INTERVAL = 100;
async function scanDirectory(root, onProgress, cancelToken2, type = "game") {
  let count = 0;
  let savedCount = 0;
  const skippedPaths = [];
  const buffer = [];
  async function walk(dir) {
    if (cancelToken2.cancelled) return;
    let entries;
    try {
      entries = await fs__namespace.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      const code = err.code;
      if (code === "EACCES" || code === "EPERM" || code === "ENOENT") {
        skippedPaths.push(dir);
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      if (cancelToken2.cancelled) return;
      const fullPath = path__namespace.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        buffer.push({
          filePath: fullPath,
          parentDir: dir,
          fileName: entry.name,
          scanRoot: root,
          type
        });
        count++;
        if (count % PROGRESS_INTERVAL === 0) {
          onProgress({ count, currentPath: fullPath, skipped: [...skippedPaths] });
        }
        if (buffer.length >= BATCH_SIZE && !cancelToken2.cancelled) {
          await batchUpsertFiles([...buffer]);
          savedCount += buffer.length;
          buffer.length = 0;
        }
      }
    }
  }
  await walk(root);
  if (buffer.length > 0 && !cancelToken2.cancelled) {
    await batchUpsertFiles([...buffer]);
    savedCount += buffer.length;
  }
  return { totalFiles: savedCount, skippedPaths, cancelled: cancelToken2.cancelled };
}
let mainWindow = null;
let cancelToken = { cancelled: false };
let activeScan = null;
let quitting = false;
const isDev = process.env["NODE_ENV"] === "development";
function createWindow() {
  mainWindow = new electron.BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: path$1.join(__dirname, "../preload/preload.js"),
      sandbox: false,
      contextIsolation: true
    }
  });
  if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path$1.join(__dirname, "../renderer/index.html"));
  }
}
electron.app.whenReady().then(async () => {
  try {
    await initialize(getDatabasePath({
      packaged: electron.app.isPackaged,
      executablePath: process.execPath,
      appPath: electron.app.getAppPath(),
      portableDirectory: process.env.PORTABLE_EXECUTABLE_DIR
    }));
  } catch {
  }
  createWindow();
  electron.app.on("activate", () => {
    if (electron.BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
electron.app.on("window-all-closed", () => {
  if (process.platform !== "darwin") electron.app.quit();
});
electron.app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  cancelToken.cancelled = true;
  void (async () => {
    try {
      await activeScan?.catch(() => {
      });
      await close();
    } finally {
      electron.app.quit();
    }
  })().catch((error) => console.error("关闭本地存储失败", error));
});
electron.ipcMain.handle("storage:info", () => getStorageInfo());
electron.ipcMain.handle("storage:open-directory", async () => {
  const info = await getStorageInfo();
  const error = await electron.shell.openPath(path$1.dirname(info.dbPath));
  if (error) throw new Error(error);
});
electron.ipcMain.handle("scan:start", async (event, { root, type }) => {
  if (quitting || activeScan) return { ok: false, error: "已有扫描正在进行，请等待扫描结束" };
  const info = await getStorageInfo();
  if (!info.ready) return { ok: false, error: info.error };
  if (quitting || activeScan) return { ok: false, error: "已有扫描正在进行，请等待扫描结束" };
  cancelToken = { cancelled: false };
  try {
    const scan = scanDirectory(
      path$1.resolve(root),
      (progress) => {
        if (!event.sender.isDestroyed()) event.sender.send("scan:progress", progress);
      },
      cancelToken,
      type
    );
    activeScan = scan;
    const result = await scan;
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    activeScan = null;
  }
});
electron.ipcMain.on("scan:cancel", () => {
  cancelToken.cancelled = true;
});
electron.ipcMain.handle("scan:delete-root", async (_, root) => {
  if (activeScan) throw new Error("请等待扫描结束后再清除记录");
  const count = await deleteByRoot(path$1.resolve(root));
  return { deletedCount: count };
});
electron.ipcMain.handle(
  "search:query",
  async (_, { term, limit, offset, type }) => {
    if (!term.trim()) {
      const rows = await getRecentFiles(20, type);
      return { rows, total: rows.length };
    }
    return searchFiles(term, limit, offset, type);
  }
);
electron.ipcMain.handle("dialog:select-folder", async () => {
  if (!mainWindow) return null;
  const result = await electron.dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"]
  });
  return result.canceled ? null : result.filePaths[0];
});
electron.ipcMain.handle("shell:open-path", async (_, filePath) => {
  await electron.shell.showItemInFolder(filePath);
});
