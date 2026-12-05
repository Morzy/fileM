"use strict";
const electron = require("electron");
const path = require("path");
const pg = require("pg");
const Store = require("electron-store");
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
const path__namespace = /* @__PURE__ */ _interopNamespaceDefault(path);
const fs__namespace = /* @__PURE__ */ _interopNamespaceDefault(fs);
let pool = null;
async function createPool(config) {
  if (pool) {
    await pool.end().catch(() => {
    });
    pool = null;
  }
  pool = new pg.Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 1e4,
    max: 5
  });
}
async function testConnection() {
  if (!pool) throw new Error("No database pool configured");
  const start = Date.now();
  const client = await pool.connect();
  try {
    await client.query("SELECT 1");
    return { latencyMs: Date.now() - start };
  } finally {
    client.release();
  }
}
async function ensureSchema() {
  if (!pool) throw new Error("No database pool configured");
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pg_trgm;

    CREATE TABLE IF NOT EXISTS file_records (
      id         BIGSERIAL PRIMARY KEY,
      file_path  TEXT NOT NULL,
      parent_dir TEXT NOT NULL,
      file_name  TEXT NOT NULL,
      scan_root  TEXT NOT NULL DEFAULT '',
      scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      type       TEXT NOT NULL DEFAULT 'game',
      CONSTRAINT uq_file_path UNIQUE (file_path)
    );

    ALTER TABLE file_records ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'game';

    CREATE INDEX IF NOT EXISTS idx_file_name_trgm ON file_records USING gin(file_name gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_file_path_trgm ON file_records USING gin(file_path gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_parent_dir     ON file_records (parent_dir);
    CREATE INDEX IF NOT EXISTS idx_scan_root      ON file_records (scan_root);
    CREATE INDEX IF NOT EXISTS idx_type           ON file_records (type);
  `);
}
async function batchUpsertFiles(rows) {
  if (!pool || rows.length === 0) return;
  const placeholders = rows.map((_, i) => {
    const b = i * 5;
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`;
  }).join(", ");
  const params = rows.flatMap((r) => [r.filePath, r.parentDir, r.fileName, r.scanRoot, r.type]);
  await pool.query(
    `INSERT INTO file_records (file_path, parent_dir, file_name, scan_root, type)
     VALUES ${placeholders}
     ON CONFLICT (file_path) DO UPDATE SET
       parent_dir = EXCLUDED.parent_dir,
       file_name  = EXCLUDED.file_name,
       scan_root  = EXCLUDED.scan_root,
       type       = EXCLUDED.type,
       scanned_at = NOW()`,
    params
  );
}
async function searchFiles(term, limit, offset, type) {
  if (!pool) throw new Error("No database pool configured");
  const pattern = `%${term}%`;
  const typeClause = type ? ` AND type = $4` : "";
  const countTypeClause = type ? ` AND type = $2` : "";
  const dataParams = [pattern, limit, offset, ...type ? [type] : []];
  const countParams = [pattern, ...type ? [type] : []];
  const [data, count] = await Promise.all([
    pool.query(
      `SELECT id, file_path, parent_dir, file_name, scanned_at, type
       FROM file_records
       WHERE (file_name ILIKE $1 OR file_path ILIKE $1)${typeClause}
       ORDER BY file_name
       LIMIT $2 OFFSET $3`,
      dataParams
    ),
    pool.query(
      `SELECT COUNT(*) AS count FROM file_records WHERE (file_name ILIKE $1 OR file_path ILIKE $1)${countTypeClause}`,
      countParams
    )
  ]);
  return {
    rows: data.rows.map((r) => ({
      id: parseInt(r.id),
      filePath: r.file_path,
      parentDir: r.parent_dir,
      fileName: r.file_name,
      scannedAt: r.scanned_at,
      type: r.type
    })),
    total: parseInt(count.rows[0].count)
  };
}
async function getRecentFiles(limit, type) {
  if (!pool) throw new Error("No database pool configured");
  const typeClause = type ? ` WHERE type = $2` : "";
  const params = [limit, ...type ? [type] : []];
  const result = await pool.query(
    `SELECT id, file_path, parent_dir, file_name, scanned_at, type
     FROM file_records${typeClause} ORDER BY scanned_at DESC LIMIT $1`,
    params
  );
  return result.rows.map((r) => ({
    id: parseInt(r.id),
    filePath: r.file_path,
    parentDir: r.parent_dir,
    fileName: r.file_name,
    scannedAt: r.scanned_at,
    type: r.type
  }));
}
async function deleteByRoot(root) {
  if (!pool) throw new Error("No database pool configured");
  const result = await pool.query("DELETE FROM file_records WHERE scan_root = $1", [root]);
  return result.rowCount ?? 0;
}
function isConnected() {
  return pool !== null;
}
const store = new Store({
  defaults: { dbConfig: null }
});
function getDbConfig() {
  return store.get("dbConfig");
}
function saveDbConfig(config) {
  store.set("dbConfig", config);
}
const BATCH_SIZE = 500;
const PROGRESS_INTERVAL = 100;
async function scanDirectory(root, onProgress, cancelToken2, type = "game") {
  let count = 0;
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
        if (buffer.length >= BATCH_SIZE) {
          await batchUpsertFiles([...buffer]);
          buffer.length = 0;
        }
      }
    }
  }
  await walk(root);
  if (buffer.length > 0 && !cancelToken2.cancelled) {
    await batchUpsertFiles([...buffer]);
  }
  return { totalFiles: count, skippedPaths, cancelled: cancelToken2.cancelled };
}
let mainWindow = null;
let cancelToken = { cancelled: false };
const isDev = process.env["NODE_ENV"] === "development";
function createWindow() {
  mainWindow = new electron.BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      sandbox: false,
      contextIsolation: true
    }
  });
  if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}
electron.app.whenReady().then(async () => {
  const savedConfig = getDbConfig();
  if (savedConfig) {
    try {
      await createPool(savedConfig);
      await ensureSchema();
    } catch {
    }
  }
  createWindow();
  electron.app.on("activate", () => {
    if (electron.BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
electron.app.on("window-all-closed", () => {
  if (process.platform !== "darwin") electron.app.quit();
});
electron.ipcMain.handle("db:test-connection", async (_, config) => {
  await createPool(config);
  const result = await testConnection();
  await ensureSchema();
  return result;
});
electron.ipcMain.handle("db:save-config", async (_, config) => {
  saveDbConfig(config);
});
electron.ipcMain.handle("db:get-config", () => getDbConfig());
electron.ipcMain.handle("db:status", async () => {
  if (!isConnected()) return { connected: false };
  try {
    const r = await testConnection();
    return { connected: true, latencyMs: r.latencyMs };
  } catch {
    return { connected: false };
  }
});
electron.ipcMain.handle("scan:start", async (event, { root, type }) => {
  if (!isConnected()) return { ok: false, error: "数据库未连接，请先在设置页面配置数据库" };
  cancelToken = { cancelled: false };
  try {
    const result = await scanDirectory(
      root,
      (progress) => event.sender.send("scan:progress", progress),
      cancelToken,
      type
    );
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
electron.ipcMain.on("scan:cancel", () => {
  cancelToken.cancelled = true;
});
electron.ipcMain.handle("scan:delete-root", async (_, root) => {
  const count = await deleteByRoot(root);
  return { deletedCount: count };
});
electron.ipcMain.handle(
  "search:query",
  async (_, { term, limit, offset, type }) => {
    if (!isConnected()) return { rows: [], total: 0, error: "No database connection" };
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
