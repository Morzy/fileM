import { useState, useEffect, type ReactNode } from 'react'
import type { Page } from '../App'

interface LayoutProps {
  currentPage: Page
  onNavigate: (page: Page) => void
  children: ReactNode
}

export default function Layout({ currentPage, onNavigate, children }: LayoutProps) {
  const [status, setStatus] = useState<{ connected: boolean; latencyMs?: number }>({ connected: false })

  useEffect(() => {
    const check = async () => {
      const s = await window.electronAPI.getDbStatus()
      setStatus(s)
    }
    check()
    const id = setInterval(check, 30000)
    return () => clearInterval(id)
  }, [])

  const navItems: { id: Page; label: string; icon: string }[] = [
    { id: 'search', label: '搜索文件', icon: '🔍' },
    { id: 'scan',   label: '扫描文件夹', icon: '📁' },
    { id: 'settings', label: '数据库设置', icon: '⚙️' }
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

        {/* DB Status */}
        <button
          onClick={() => onNavigate('settings')}
          className="px-5 py-4 border-t border-gray-800 flex items-center gap-2.5 hover:bg-gray-800 transition-colors w-full text-left"
        >
          <div
            className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
              status.connected ? 'bg-green-400' : 'bg-red-500'
            }`}
          />
          <span className="text-xs text-gray-500 truncate">
            {status.connected
              ? `数据库已连接 ${status.latencyMs}ms`
              : '数据库未连接'}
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
