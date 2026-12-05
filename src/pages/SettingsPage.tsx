import { useState, useEffect, useCallback } from 'react'
import type { StorageInfo } from '../types/ipc'

export default function SettingsPage() {
  const [info, setInfo] = useState<StorageInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setInfo(await window.electronAPI.getStorageInfo())
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const openDirectory = async () => {
    try {
      await window.electronAPI.openDataDirectory()
    } catch (error) {
      setError((error as Error).message)
    }
  }

  return (
    <div className="h-full overflow-y-auto p-8">
      <div className="max-w-2xl">
        <h2 className="text-xl font-semibold text-gray-900 mb-1">本地数据</h2>
        <p className="text-sm text-gray-500 mb-6">文件索引自动保存在本机，无需配置数据库连接。</p>
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 space-y-5">
          <div>
            <p className="text-sm font-medium text-gray-700 mb-1">存储状态</p>
            <p className={`text-sm ${info?.ready ? 'text-green-700' : 'text-red-600'}`}>
              {loading ? '正在检查...' : info?.ready ? '本地存储已就绪' : '本地存储不可用'}
            </p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-700 mb-1">索引文件位置</p>
            <p className="text-sm font-mono text-gray-600 break-all select-text">{info?.dbPath || '—'}</p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-700 mb-1">已保存文件</p>
            <p className="text-2xl font-semibold text-gray-900">{info?.ready ? info.totalRecords.toLocaleString() : '—'}</p>
          </div>
          {(error || info?.error) && (
            <div role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 break-all">
              {error || info?.error}
            </div>
          )}
          <div className="flex gap-3">
            <button onClick={openDirectory} disabled={!info?.ready}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50">
              打开数据目录
            </button>
            <button onClick={refresh} disabled={loading}
              className="px-4 py-2 text-sm text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50">
              刷新
            </button>
          </div>
        </div>
        <p className="text-xs text-gray-500 mt-4">
          数据保存在应用目录的 data 文件夹内。若目录没有写入权限，请将应用安装到可写的目录后重新启动。
        </p>
      </div>
    </div>
  )
}
