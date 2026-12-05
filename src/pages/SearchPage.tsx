import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo
} from 'react'
import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  flexRender,
  createColumnHelper,
  type SortingState
} from '@tanstack/react-table'
import type { SearchResult } from '../types/ipc'

const PAGE_SIZE = 200
const DEBOUNCE_MS = 300

const col = createColumnHelper<SearchResult>()

export default function SearchPage() {
  const [term, setTerm] = useState('')
  const [type, setType] = useState<'game' | 'manga'>('game')
  const [rows, setRows] = useState<SearchResult[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [loading, setLoading] = useState(false)
  const [dbError, setDbError] = useState<string | null>(null)
  const [sorting, setSorting] = useState<SortingState>([])
  const [copied, setCopied] = useState<number | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestIdRef = useRef(0)

  const doSearch = useCallback(async (q: string, off: number, append: boolean, t: string) => {
    const requestId = ++requestIdRef.current
    setLoading(true)
    setDbError(null)
    try {
      const r = await window.electronAPI.search(q, PAGE_SIZE, off, t)
      if (requestId !== requestIdRef.current) return
      setTotal(r.total)
      setRows(prev => append ? [...prev, ...r.rows] : r.rows)
      setOffset(off + r.rows.length)
    } catch (err: unknown) {
      if (requestId !== requestIdRef.current) return
      setDbError((err as Error).message)
      if (!append) setRows([])
      setTotal(0)
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [])

  // Debounced search on term or type change
  useEffect(() => {
    ++requestIdRef.current
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      setOffset(0)
      doSearch(term, 0, false, type)
    }, DEBOUNCE_MS)
    return () => {
      ++requestIdRef.current
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [term, type, doSearch])

  const handleLoadMore = () => doSearch(term, offset, true, type)

  const handleCopy = (row: SearchResult) => {
    navigator.clipboard.writeText(row.filePath)
    setCopied(row.id)
    setTimeout(() => setCopied(null), 1500)
  }

  const handleOpenFolder = (row: SearchResult) => {
    window.electronAPI.openInExplorer(row.filePath)
  }

  const columns = useMemo(
    () => [
      col.accessor('fileName', {
        header: '文件名',
        size: 280,
        cell: info => (
          <span className="font-mono text-sm text-gray-800 truncate block" title={info.getValue()}>
            {info.getValue()}
          </span>
        )
      }),
      col.accessor('parentDir', {
        header: '所在目录',
        size: 400,
        cell: info => (
          <span className="text-sm text-gray-500 font-mono truncate block" title={info.getValue()}>
            {info.getValue()}
          </span>
        )
      }),
      col.display({
        id: 'actions',
        header: '操作',
        size: 120,
        cell: ({ row }) => (
          <div className="flex gap-2">
            <button
              onClick={() => handleCopy(row.original)}
              className="text-xs px-2 py-1 rounded bg-gray-100 hover:bg-blue-100 hover:text-blue-700 transition-colors"
              title="复制完整路径"
            >
              {copied === row.original.id ? '✓ 已复制' : '📋 复制'}
            </button>
            <button
              onClick={() => handleOpenFolder(row.original)}
              className="text-xs px-2 py-1 rounded bg-gray-100 hover:bg-gray-200 transition-colors"
              title="在资源管理器中打开"
            >
              📂
            </button>
          </div>
        )
      })
    ],
    [copied]
  )

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    manualPagination: true
  })

  return (
    <div className="h-full flex flex-col">
      {/* Header / Search bar */}
      <div className="px-6 pt-6 pb-4 border-b border-gray-200 bg-white">
        <h2 className="text-xl font-semibold text-gray-900 mb-3">搜索文件</h2>

        {/* Type selector */}
        <div className="flex gap-1 p-1 bg-gray-100 rounded-lg w-fit mb-3">
          {(['game', 'manga'] as const).map(t => (
            <button
              key={t}
              onClick={() => setType(t)}
              className={`px-4 py-1.5 text-sm font-medium rounded-md transition-colors ${
                type === t
                  ? 'bg-white text-blue-700 shadow-sm'
                  : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {t === 'game' ? '🎮 游戏' : '📚 漫画'}
            </button>
          ))}
        </div>

        <div className="flex gap-3">
          <div className="relative flex-1">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">🔍</span>
            <input
              type="text"
              value={term}
              onChange={e => setTerm(e.target.value)}
              placeholder="输入文件名或路径关键词（支持模糊匹配）..."
              className="w-full pl-9 pr-4 py-2.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              autoFocus
            />
          </div>
        </div>
        <div className="mt-2 flex items-center justify-between">
          <span className="text-xs text-gray-500">
            {term
              ? loading
                ? '搜索中...'
                : `找到 ${total.toLocaleString()} 条结果`
              : loading
              ? '加载中...'
              : `最近 ${rows.length} 条记录`}
          </span>
          {loading && (
            <span className="text-xs text-blue-500 animate-pulse">查询中...</span>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto">
        {dbError ? (
          <div className="flex flex-col items-center justify-center h-full text-gray-400">
            <p className="text-4xl mb-3">🔌</p>
            <p className="text-sm text-red-500 mb-1">无法读取本地索引</p>
            <p className="text-xs text-gray-500 max-w-xl px-6 break-all">{dbError}</p>
            <p className="text-xs text-gray-400 mt-2">请在“本地数据”页面查看存储状态</p>
          </div>
        ) : rows.length === 0 && !loading ? (
          <div className="flex flex-col items-center justify-center h-full text-gray-400">
            <p className="text-4xl mb-3">🗂</p>
            <p className="text-sm">
              {term ? '未找到匹配的文件' : '先扫描文件夹，或输入关键词搜索'}
            </p>
          </div>
        ) : (
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0 bg-gray-50 border-b border-gray-200 z-10">
              {table.getHeaderGroups().map(hg => (
                <tr key={hg.id}>
                  {hg.headers.map(header => (
                    <th
                      key={header.id}
                      style={{ width: header.getSize() }}
                      onClick={header.column.getToggleSortingHandler()}
                      className={`px-4 py-3 text-xs font-semibold text-gray-600 uppercase tracking-wide select-none ${
                        header.column.getCanSort() ? 'cursor-pointer hover:text-gray-900' : ''
                      }`}
                    >
                      <span className="flex items-center gap-1">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {header.column.getIsSorted() === 'asc' && ' ↑'}
                        {header.column.getIsSorted() === 'desc' && ' ↓'}
                      </span>
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row, i) => (
                <tr
                  key={row.id}
                  className={`border-b border-gray-100 hover:bg-blue-50 transition-colors ${
                    i % 2 === 0 ? 'bg-white' : 'bg-gray-50/50'
                  }`}
                >
                  {row.getVisibleCells().map(cell => (
                    <td
                      key={cell.id}
                      style={{ width: cell.column.getSize(), maxWidth: cell.column.getSize() }}
                      className="px-4 py-2.5 overflow-hidden"
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Load more */}
      {!dbError && rows.length < total && (
        <div className="px-6 py-3 border-t border-gray-200 bg-white flex items-center justify-between">
          <span className="text-xs text-gray-500">
            显示 {rows.length.toLocaleString()} / {total.toLocaleString()} 条
          </span>
          <button
            onClick={handleLoadMore}
            disabled={loading}
            className="px-4 py-1.5 text-sm text-blue-600 border border-blue-200 rounded-md hover:bg-blue-50 disabled:opacity-50 transition-colors"
          >
            {loading ? '加载中...' : `加载更多 ${PAGE_SIZE} 条`}
          </button>
        </div>
      )}
    </div>
  )
}
