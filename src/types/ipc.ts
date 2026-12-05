export interface DbConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
}

export interface ScanProgress {
  count: number
  currentPath: string
  skipped: string[]
}

export interface ScanResult {
  ok: boolean
  totalFiles?: number
  skippedPaths?: string[]
  cancelled?: boolean
  error?: string
}

export interface SearchResult {
  id: number
  filePath: string
  parentDir: string
  fileName: string
  scannedAt: string
  type: string
}

export interface DbStatus {
  connected: boolean
  latencyMs?: number
}

export interface ElectronAPI {
  testConnection: (config: DbConfig) => Promise<{ latencyMs: number }>
  saveConfig: (config: DbConfig) => Promise<void>
  getConfig: () => Promise<DbConfig | null>
  getDbStatus: () => Promise<DbStatus>
  startScan: (root: string, type: string) => Promise<ScanResult>
  cancelScan: () => void
  deleteRoot: (root: string) => Promise<{ deletedCount: number }>
  onProgress: (cb: (progress: ScanProgress) => void) => () => void
  search: (term: string, limit: number, offset: number, type?: string) => Promise<{ rows: SearchResult[]; total: number }>
  selectFolder: () => Promise<string | null>
  openInExplorer: (filePath: string) => Promise<void>
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
