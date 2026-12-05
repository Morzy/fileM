import * as fs from 'fs'
import * as path from 'path'
import { batchUpsertFiles, type FileRow } from './db'

export interface ScanProgress {
  count: number
  currentPath: string
  skipped: string[]
}

export interface ScanResult {
  totalFiles: number
  skippedPaths: string[]
  cancelled: boolean
}

export interface CancelToken {
  cancelled: boolean
}

const BATCH_SIZE = 500
const PROGRESS_INTERVAL = 100

export async function scanDirectory(
  root: string,
  onProgress: (progress: ScanProgress) => void,
  cancelToken: CancelToken,
  type: string = 'game'
): Promise<ScanResult> {
  let count = 0
  let savedCount = 0
  const skippedPaths: string[] = []
  const buffer: FileRow[] = []

  async function walk(dir: string): Promise<void> {
    if (cancelToken.cancelled) return

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
        skippedPaths.push(dir)
        return
      }
      throw err
    }

    for (const entry of entries) {
      if (cancelToken.cancelled) return

      const fullPath = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        buffer.push({
          filePath: fullPath,
          parentDir: dir,
          fileName: entry.name,
          scanRoot: root,
          type
        })
        count++

        if (count % PROGRESS_INTERVAL === 0) {
          onProgress({ count, currentPath: fullPath, skipped: [...skippedPaths] })
        }

        if (buffer.length >= BATCH_SIZE && !cancelToken.cancelled) {
          await batchUpsertFiles([...buffer])
          savedCount += buffer.length
          buffer.length = 0
        }
      }
    }
  }

  await walk(root)

  if (buffer.length > 0 && !cancelToken.cancelled) {
    await batchUpsertFiles([...buffer])
    savedCount += buffer.length
  }

  return { totalFiles: savedCount, skippedPaths, cancelled: cancelToken.cancelled }
}
