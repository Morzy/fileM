import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { FileRow, StorageRequest, StorageResponse } from './storage-types'

const port = parentPort!
const dbPath: string = workerData.dbPath
let db: Database.Database | undefined
const columns = `id, file_path AS filePath, parent_dir AS parentDir,
  file_name AS fileName, scanned_at AS scannedAt, type`

function reply(response: StorageResponse): void {
  port.postMessage(response)
}

try {
  mkdirSync(path.dirname(dbPath), { recursive: true })
  db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  const version = db.pragma('user_version', { simple: true }) as number
  if (version > 1) throw new Error('索引由更新版本的 FileM 创建，请升级应用')
  db.transaction(() => {
    db!.exec(`
      CREATE TABLE IF NOT EXISTS file_records (
        id INTEGER PRIMARY KEY,
        file_path TEXT NOT NULL UNIQUE,
        parent_dir TEXT NOT NULL,
        file_name TEXT NOT NULL,
        scan_root TEXT NOT NULL,
        scanned_at TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'game',
        search_name TEXT NOT NULL,
        search_path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scan_root ON file_records(scan_root);
      CREATE INDEX IF NOT EXISTS idx_type_name ON file_records(type, file_name, id);
      CREATE INDEX IF NOT EXISTS idx_scanned_at ON file_records(scanned_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_type_scanned_at ON file_records(type, scanned_at DESC, id DESC);
      PRAGMA user_version = 1;
    `)
  })()

  const upsert = db.prepare(`
    INSERT INTO file_records
      (file_path, parent_dir, file_name, scan_root, scanned_at, type, search_name, search_path)
    VALUES (@filePath, @parentDir, @fileName, @scanRoot, @scannedAt, @type, @searchName, @searchPath)
    ON CONFLICT(file_path) DO UPDATE SET
      parent_dir = excluded.parent_dir, file_name = excluded.file_name,
      scan_root = excluded.scan_root, scanned_at = excluded.scanned_at,
      type = excluded.type, search_name = excluded.search_name, search_path = excluded.search_path
  `)
  const writeBatch = db.transaction((rows: FileRow[]) => {
    const scannedAt = new Date().toISOString()
    for (const row of rows) {
      upsert.run({ ...row, scannedAt, searchName: row.fileName.toLowerCase(), searchPath: row.filePath.toLowerCase() })
    }
  })
  const countRecords = db.prepare('SELECT COUNT(*) AS count FROM file_records')
  const deleteRoot = db.prepare('DELETE FROM file_records WHERE scan_root = ?')
  const searchStatements = [false, true].map(withType => {
    const where = `(instr(search_name, @term) > 0 OR instr(search_path, @term) > 0)${withType ? ' AND type = @type' : ''}`
    return {
      rows: db!.prepare(`SELECT ${columns} FROM file_records WHERE ${where} ORDER BY file_name, id LIMIT @limit OFFSET @offset`),
      count: db!.prepare(`SELECT COUNT(*) AS count FROM file_records WHERE ${where}`)
    }
  })
  const recentStatements = [false, true].map(withType => db!.prepare(
    `SELECT ${columns} FROM file_records ${withType ? 'WHERE type = @type' : ''}
     ORDER BY scanned_at DESC, id DESC LIMIT @limit`
  ))

  port.on('message', (request: StorageRequest) => {
    try {
      let result: unknown
      switch (request.operation) {
        case 'upsert':
          writeBatch(request.rows)
          break
        case 'search': {
          const statements = searchStatements[request.type ? 1 : 0]
          const params = { term: request.term.toLowerCase(), ...(request.type ? { type: request.type } : {}), limit: request.limit, offset: request.offset }
          result = db!.transaction(() => ({
            rows: statements.rows.all(params),
            total: (statements.count.get(params) as { count: number }).count
          }))()
          break
        }
        case 'recent':
          result = recentStatements[request.type ? 1 : 0].all({ limit: request.limit, ...(request.type ? { type: request.type } : {}) })
          break
        case 'deleteRoot':
          result = deleteRoot.run(request.root).changes
          break
        case 'info':
          result = { ready: true, dbPath, totalRecords: (countRecords.get() as { count: number }).count }
          break
        case 'close':
          db!.close()
          break
      }
      reply({ id: request.id, result })
      if (request.operation === 'close') port.close()
    } catch (error) {
      reply({ id: request.id, error: (error as Error).message })
    }
  })
  reply({ id: 0, result: true })
} catch (error) {
  db?.close()
  reply({ id: 0, error: `无法打开本地索引 ${dbPath}：${(error as Error).message}` })
  port.close()
}
