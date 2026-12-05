import { Pool } from 'pg'
import type { DbConfig } from './config-store'

let pool: Pool | null = null

export async function createPool(config: DbConfig): Promise<void> {
  if (pool) {
    await pool.end().catch(() => {})
    pool = null
  }
  pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    max: 5
  })
}

export async function testConnection(): Promise<{ latencyMs: number }> {
  if (!pool) throw new Error('No database pool configured')
  const start = Date.now()
  const client = await pool.connect()
  try {
    await client.query('SELECT 1')
    return { latencyMs: Date.now() - start }
  } finally {
    client.release()
  }
}

export async function ensureSchema(): Promise<void> {
  if (!pool) throw new Error('No database pool configured')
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
  `)
}

export interface FileRow {
  filePath: string
  parentDir: string
  fileName: string
  scanRoot: string
  type: string
}

export async function batchUpsertFiles(rows: FileRow[]): Promise<void> {
  if (!pool || rows.length === 0) return

  const placeholders = rows
    .map((_, i) => {
      const b = i * 5
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`
    })
    .join(', ')

  const params = rows.flatMap(r => [r.filePath, r.parentDir, r.fileName, r.scanRoot, r.type])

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
  )
}

export interface SearchResult {
  id: number
  filePath: string
  parentDir: string
  fileName: string
  scannedAt: string
  type: string
}

export async function searchFiles(
  term: string,
  limit: number,
  offset: number,
  type?: string
): Promise<{ rows: SearchResult[]; total: number }> {
  if (!pool) throw new Error('No database pool configured')
  const pattern = `%${term}%`

  const typeClause = type ? ` AND type = $4` : ''
  const countTypeClause = type ? ` AND type = $2` : ''
  const dataParams: unknown[] = [pattern, limit, offset, ...(type ? [type] : [])]
  const countParams: unknown[] = [pattern, ...(type ? [type] : [])]

  const [data, count] = await Promise.all([
    pool.query<{ id: string; file_path: string; parent_dir: string; file_name: string; scanned_at: string; type: string }>(
      `SELECT id, file_path, parent_dir, file_name, scanned_at, type
       FROM file_records
       WHERE (file_name ILIKE $1 OR file_path ILIKE $1)${typeClause}
       ORDER BY file_name
       LIMIT $2 OFFSET $3`,
      dataParams
    ),
    pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM file_records WHERE (file_name ILIKE $1 OR file_path ILIKE $1)${countTypeClause}`,
      countParams
    )
  ])

  return {
    rows: data.rows.map(r => ({
      id: parseInt(r.id),
      filePath: r.file_path,
      parentDir: r.parent_dir,
      fileName: r.file_name,
      scannedAt: r.scanned_at,
      type: r.type
    })),
    total: parseInt(count.rows[0].count)
  }
}

export async function getRecentFiles(limit: number, type?: string): Promise<SearchResult[]> {
  if (!pool) throw new Error('No database pool configured')
  const typeClause = type ? ` WHERE type = $2` : ''
  const params: unknown[] = [limit, ...(type ? [type] : [])]
  const result = await pool.query<{
    id: string; file_path: string; parent_dir: string; file_name: string; scanned_at: string; type: string
  }>(
    `SELECT id, file_path, parent_dir, file_name, scanned_at, type
     FROM file_records${typeClause} ORDER BY scanned_at DESC LIMIT $1`,
    params
  )
  return result.rows.map(r => ({
    id: parseInt(r.id),
    filePath: r.file_path,
    parentDir: r.parent_dir,
    fileName: r.file_name,
    scannedAt: r.scanned_at,
    type: r.type
  }))
}

export async function deleteByRoot(root: string): Promise<number> {
  if (!pool) throw new Error('No database pool configured')
  const result = await pool.query('DELETE FROM file_records WHERE scan_root = $1', [root])
  return result.rowCount ?? 0
}

export function isConnected(): boolean {
  return pool !== null
}
