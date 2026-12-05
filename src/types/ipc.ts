import type { SearchResult, StorageInfo } from '../../electron/storage-types'
export type { SearchResult, StorageInfo } from '../../electron/storage-types'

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

export interface ElectronAPI {
  getStorageInfo: () => Promise<StorageInfo>
  openDataDirectory: () => Promise<void>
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
