import { useState, useEffect, useRef } from 'react'
import type { ScanProgress } from '../types/ipc'

interface ScanLog {
  timestamp: string
  root: string
  totalFiles: number
  skipped: string[]
  cancelled: boolean
  type: string
}

export default function ScanPage() {
  const [root, setRoot] = useState('')
  const [type, setType] = useState<'game' | 'manga'>('game')
  const [scanning, setScanning] = useState(false)
  const [progress, setProgress] = useState<ScanProgress | null>(null)
  const [logs, setLogs] = useState<ScanLog[]>([])
  const [confirmClear, setConfirmClear] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  const handleBrowse = async () => {
    try {
      const folder = await window.electronAPI.selectFolder()
      if (folder) setRoot(folder)
    } catch (error) {
      setError((error as Error).message)
    }
  }

  const handleScan = async () => {
    if (!root || scanning) return
    setScanning(true)
    setError(null)
    setProgress({ count: 0, currentPath: '正在初始化...', skipped: [] })

    cleanupRef.current = window.electronAPI.onProgress(p => setProgress(p))

    try {
      const result = await window.electronAPI.startScan(root, type)
      if (!result.ok) {
        setError(result.error || '扫描失败')
        return
      }
      setLogs(prev => [
        {
          timestamp: new Date().toLocaleString('zh-CN'),
          root,
          type,
          totalFiles: result.totalFiles ?? 0,
          skipped: result.skippedPaths ?? [],
          cancelled: result.cancelled ?? false
        },
        ...prev
      ])
    } catch (error) {
      setError((error as Error).message)
    } finally {
      cleanupRef.current?.()
      cleanupRef.current = null
      setScanning(false)
      setProgress(null)
    }
  }

  const handleCancel = () => {
    window.electronAPI.cancelScan()
  }

  const handleClearRoot = async () => {
    if (!root) return
    if (!confirmClear) {
      setConfirmClear(true)
      setTimeout(() => setConfirmClear(false), 3000)
      return
    }
    setConfirmClear(false)
    try {
      const r = await window.electronAPI.deleteRoot(root)
      setError(null)
      alert(`已清除 ${r.deletedCount} 条记录`)
    } catch (error) {
      setError((error as Error).message)
    }
  }

  useEffect(() => () => { cleanupRef.current?.() }, [])

  return (
    <div className="h-full flex flex-col p-6 gap-5">
      <div>
        <h2 className="text-xl font-semibold text-gray-900 mb-1">扫描文件夹</h2>
        <p className="text-sm text-gray-500">将指定文件夹下所有文件的路径信息保存到本地索引</p>
      </div>
      {error && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-lg p-4 text-sm text-red-700 break-all">
          {error}
        </div>
      )}

      {/* Controls */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-5 space-y-4">
        {/* Folder picker */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">扫描目录</label>
          <div className="flex gap-2">
            <input
              type="text"
              value={root}
              onChange={e => setRoot(e.target.value)}
              placeholder="输入路径，或点击浏览..."
              disabled={scanning}
              className="flex-1 px-3 py-2 border border-gray-300 rounded-md text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent disabled:bg-gray-50"
            />
            <button
              onClick={handleBrowse}
              disabled={scanning}
              className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 transition-colors"
            >
              浏览
            </button>
          </div>
        </div>

        {/* Type selector */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">文件类型</label>
          <div className="flex gap-1 p-1 bg-gray-100 rounded-lg w-fit">
            {(['game', 'manga'] as const).map(t => (
              <button
                key={t}
                onClick={() => setType(t)}
                disabled={scanning}
                className={`px-4 py-1.5 text-sm font-medium rounded-md transition-colors disabled:cursor-not-allowed ${
                  type === t
                    ? 'bg-white text-blue-700 shadow-sm'
                    : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {t === 'game' ? '🎮 游戏' : '📚 漫画'}
              </button>
            ))}
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex gap-3">
          {!scanning ? (
            <button
              onClick={handleScan}
              disabled={!root}
              className="px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              ▶ 开始扫描
            </button>
          ) : (
            <button
              onClick={handleCancel}
              className="px-5 py-2 text-sm font-medium text-white bg-red-500 rounded-md hover:bg-red-600 transition-colors"
            >
              ⏹ 停止扫描
            </button>
          )}

          <button
            onClick={handleClearRoot}
            disabled={!root || scanning}
            className={`px-4 py-2 text-sm font-medium rounded-md border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              confirmClear
                ? 'bg-red-50 text-red-700 border-red-300 hover:bg-red-100'
                : 'text-gray-600 border-gray-300 hover:bg-gray-50'
            }`}
          >
            {confirmClear ? '⚠️ 再次点击确认清除' : '🗑 清除该目录记录'}
          </button>
        </div>
      </div>

      {/* Progress */}
      {scanning && progress && (
        <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-blue-800">扫描进行中...</span>
            <span className="text-sm text-blue-600 font-mono">{progress.count.toLocaleString()} 个文件</span>
          </div>
          {/* Indeterminate progress bar */}
          <div className="w-full h-1.5 bg-blue-200 rounded-full overflow-hidden">
            <div className="h-full bg-blue-500 rounded-full animate-[progress_1.5s_ease-in-out_infinite]" style={{ width: '40%' }} />
          </div>
          <p className="text-xs text-blue-600 font-mono truncate">{progress.currentPath}</p>
          {progress.skipped.length > 0 && (
            <p className="text-xs text-amber-600">⚠️ 已跳过 {progress.skipped.length} 个无权限目录</p>
          )}
        </div>
      )}

      {/* Scan history */}
      {logs.length > 0 && (
        <div className="flex-1 overflow-y-auto">
          <h3 className="text-sm font-medium text-gray-700 mb-2">扫描历史</h3>
          <div className="space-y-2">
            {logs.map((log, i) => (
              <div key={i} className="bg-white border border-gray-200 rounded-lg p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5">
                      <span className={`text-xs font-medium ${log.cancelled ? 'text-amber-600' : 'text-green-600'}`}>
                        {log.cancelled ? '⚠️ 已中止' : '✅ 完成'}
                      </span>
                      <span className="text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-500">
                        {log.type === 'game' ? '🎮 游戏' : '📚 漫画'}
                      </span>
                      <span className="text-xs text-gray-400">{log.timestamp}</span>
                    </div>
                    <p className="text-sm font-mono text-gray-700 truncate">{log.root}</p>
                  </div>
                  <span className="text-sm font-medium text-gray-900 flex-shrink-0">
                    {log.totalFiles.toLocaleString()} 个文件
                  </span>
                </div>
                {log.skipped.length > 0 && (
                  <details className="mt-2">
                    <summary className="text-xs text-amber-600 cursor-pointer">
                      ⚠️ {log.skipped.length} 个目录无权限访问
                    </summary>
                    <ul className="mt-1 space-y-0.5">
                      {log.skipped.map((p, j) => (
                        <li key={j} className="text-xs font-mono text-gray-500 truncate">{p}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
