import { Worker } from 'node:worker_threads'
import { getWorkerPath } from './storage-path'
import type { FileRow, SearchResult, StorageCommand, StorageInfo, StorageResponse } from './storage-types'
export type { FileRow, SearchResult } from './storage-types'

let worker: Worker | null = null
let ready = false
let dbPath = ''
let lastError = '本地存储尚未初始化'
let nextId = 1
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

function fail(error: Error): void {
  ready = false
  lastError = error.message
  for (const request of pending.values()) request.reject(error)
  pending.clear()
}

export async function initialize(filePath: string): Promise<void> {
  if (worker) throw new Error('本地存储已初始化')
  dbPath = filePath
  const initialized = new Promise<void>((resolve, reject) => {
    pending.set(0, { resolve: () => { ready = true; resolve() }, reject })
  })
  try {
    worker = new Worker(getWorkerPath(__dirname), { workerData: { dbPath } })
    worker.on('message', (response: StorageResponse) => {
      const request = pending.get(response.id)
      if (!request) return
      pending.delete(response.id)
      if (response.error) {
        if (response.id === 0) lastError = response.error
        request.reject(new Error(response.error))
      } else {
        request.resolve(response.result)
      }
    })
    worker.on('error', fail)
    worker.on('exit', () => {
      if (ready || pending.size) fail(new Error('本地存储进程已退出，请重新启动应用'))
      worker = null
    })
  } catch (error) {
    fail(error as Error)
  }
  await initialized
}

function request<T>(command: StorageCommand): Promise<T> {
  if (!worker || !ready) return Promise.reject(new Error(lastError))
  const id = nextId++
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: value => resolve(value as T), reject })
    try {
      worker!.postMessage({ id, ...command })
    } catch (error) {
      pending.delete(id)
      reject(error as Error)
    }
  })
}

export async function getStorageInfo(): Promise<StorageInfo> {
  if (!ready) return { ready: false, dbPath, totalRecords: 0, error: lastError }
  try {
    return await request<StorageInfo>({ operation: 'info' })
  } catch (error) {
    return { ready: false, dbPath, totalRecords: 0, error: (error as Error).message }
  }
}

export function batchUpsertFiles(rows: FileRow[]): Promise<void> {
  return request({ operation: 'upsert', rows })
}

export function searchFiles(term: string, limit: number, offset: number, type?: string): Promise<{ rows: SearchResult[]; total: number }> {
  return request({ operation: 'search', term, limit, offset, type })
}

export function getRecentFiles(limit: number, type?: string): Promise<SearchResult[]> {
  return request({ operation: 'recent', limit, type })
}

export function deleteByRoot(root: string): Promise<number> {
  return request({ operation: 'deleteRoot', root })
}

export async function close(): Promise<void> {
  const currentWorker = worker
  if (!currentWorker) return
  try {
    if (ready) await request({ operation: 'close' })
  } finally {
    ready = false
    await currentWorker.terminate()
    worker = null
  }
}
