import { useState, useEffect, type ReactNode } from 'react'
import type { Page } from '../App'
import type { StorageInfo } from '../types/ipc'

interface LayoutProps {
  currentPage: Page
  onNavigate: (page: Page) => void
  children: ReactNode
}

export default function Layout({ currentPage, onNavigate, children }: LayoutProps) {
  const [status, setStatus] = useState<StorageInfo | null>(null)

  useEffect(() => {
    let mounted = true
    const check = async () => {
      try {
        const s = await window.electronAPI.getStorageInfo()
        if (mounted) setStatus(s)
      } catch (error) {
        if (mounted) setStatus({ ready: false, dbPath: '', totalRecords: 0, error: (error as Error).message })
      }
    }
    check()
    const id = setInterval(check, 30000)
    return () => { mounted = false; clearInterval(id) }
  }, [currentPage])

  const navItems: { id: Page; label: string; icon: string }[] = [
    { id: 'search', label: '搜索文件', icon: '🔍' },
    { id: 'scan',   label: '扫描文件夹', icon: '📁' },
    { id: 'settings', label: '本地数据', icon: '⚙️' }
  ]

  return (
    <div className="flex h-screen bg-gray-50 overflow-hidden">
      {/* Sidebar */}
      <aside className="w-48 bg-gray-900 flex flex-col flex-shrink-0">
        {/* Logo */}
        <div className="px-5 py-5 border-b border-gray-800">
          <h1 className="text-white font-bold text-xl tracking-wide">FileM</h1>
          <p className="text-gray-500 text-xs mt-0.5">文件目录管理器</p>
        </div>

        {/* Nav */}
        <nav className="flex-1 py-3">
          {navItems.map(({ id, label, icon }) => (
            <button
              key={id}
              onClick={() => onNavigate(id)}
              className={`w-full flex items-center gap-3 px-5 py-3 text-sm transition-colors text-left ${
                currentPage === id
                  ? 'bg-blue-600 text-white'
                  : 'text-gray-400 hover:bg-gray-800 hover:text-white'
              }`}
            >
              <span>{icon}</span>
              <span>{label}</span>
            </button>
          ))}
        </nav>

        {/* Local storage status */}
        <button
          onClick={() => onNavigate('settings')}
          className="px-5 py-4 border-t border-gray-800 flex items-center gap-2.5 hover:bg-gray-800 transition-colors w-full text-left"
        >
          <div
            className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
              status?.ready ? 'bg-green-400' : 'bg-red-500'
            }`}
          />
          <span className="text-xs text-gray-500 truncate">
            {status?.ready ? '本地存储已就绪' : status ? '本地存储不可用' : '正在检查本地存储'}
          </span>
        </button>
      </aside>

      {/* Main content */}
      <main className="flex-1 overflow-hidden">
        {children}
      </main>
    </div>
  )
}
