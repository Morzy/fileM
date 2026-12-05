import { useState, useEffect } from 'react'
import type { DbConfig } from '../types/ipc'

export default function SettingsPage() {
  const [form, setForm] = useState<DbConfig>({
    host: '',
    port: 5432,
    database: '',
    user: '',
    password: ''
  })
  const [showPassword, setShowPassword] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [saved, setSaved] = useState(false)

  // Load saved config on mount
  useEffect(() => {
    window.electronAPI.getConfig().then(config => {
      if (config) setForm(config)
    })
  }, [])

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const r = await window.electronAPI.testConnection(form)
      setTestResult({ ok: true, message: `连接成功（延迟 ${r.latencyMs}ms）` })
    } catch (err: unknown) {
      setTestResult({ ok: false, message: (err as Error).message || '连接失败' })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    await window.electronAPI.saveConfig(form)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  const field = (
    label: string,
    key: keyof DbConfig,
    type: string = 'text',
    placeholder?: string
  ) => (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">{label}</label>
      <input
        type={type}
        value={form[key]}
        onChange={e =>
          setForm(f => ({
            ...f,
            [key]: key === 'port' ? parseInt(e.target.value) || 5432 : e.target.value
          }))
        }
        placeholder={placeholder}
        className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
      />
    </div>
  )

  return (
    <div className="h-full overflow-y-auto p-8">
      <div className="max-w-lg">
        <h2 className="text-xl font-semibold text-gray-900 mb-1">数据库连接配置</h2>
        <p className="text-sm text-gray-500 mb-6">配置阿里云 PostgreSQL 连接信息</p>

        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 space-y-4">
          {field('主机地址', 'host', 'text', 'e.g. rm-xxx.pg.rds.aliyuncs.com')}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">端口</label>
            <input
              type="number"
              value={form.port}
              onChange={e => setForm(f => ({ ...f, port: parseInt(e.target.value) || 5432 }))}
              className="w-32 px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>

          {field('数据库名', 'database', 'text', 'e.g. file_manager')}
          {field('用户名', 'user', 'text')}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">密码</label>
            <div className="flex gap-2">
              <input
                type={showPassword ? 'text' : 'password'}
                value={form.password}
                onChange={e => setForm(f => ({ ...f, password: e.target.value }))}
                className="flex-1 px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
              <button
                type="button"
                onClick={() => setShowPassword(v => !v)}
                className="px-3 py-2 text-sm text-gray-500 border border-gray-300 rounded-md hover:bg-gray-50"
              >
                {showPassword ? '隐藏' : '显示'}
              </button>
            </div>
          </div>

          {/* Test result */}
          {testResult && (
            <div
              className={`flex items-center gap-2 px-3 py-2 rounded-md text-sm ${
                testResult.ok
                  ? 'bg-green-50 text-green-700 border border-green-200'
                  : 'bg-red-50 text-red-700 border border-red-200'
              }`}
            >
              <span>{testResult.ok ? '✅' : '❌'}</span>
              <span>{testResult.message}</span>
            </div>
          )}

          {/* Actions */}
          <div className="flex gap-3 pt-2">
            <button
              onClick={handleTest}
              disabled={testing || !form.host}
              className="px-4 py-2 text-sm font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {testing ? '测试中...' : '测试连接'}
            </button>
            <button
              onClick={handleSave}
              disabled={!form.host}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {saved ? '✓ 已保存' : '保存配置'}
            </button>
          </div>
        </div>

        <p className="text-xs text-gray-400 mt-4">
          ⚠️ 配置保存在本地系统中，密码不会上传任何服务器
        </p>
      </div>
    </div>
  )
}
