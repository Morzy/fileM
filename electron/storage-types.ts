export interface FileRow {
  filePath: string
  parentDir: string
  fileName: string
  scanRoot: string
  type: string
}

export interface SearchResult {
  id: number
  filePath: string
  parentDir: string
  fileName: string
  scannedAt: string
  type: string
}

export interface StorageInfo {
  ready: boolean
  dbPath: string
  totalRecords: number
  error?: string
}

export type StorageCommand =
  | { operation: 'upsert'; rows: FileRow[] }
  | { operation: 'search'; term: string; limit: number; offset: number; type?: string }
  | { operation: 'recent'; limit: number; type?: string }
  | { operation: 'deleteRoot'; root: string }
  | { operation: 'info' }
  | { operation: 'close' }

export type StorageRequest = StorageCommand & { id: number }
export interface StorageResponse {
  id: number
  result?: unknown
  error?: string
}
