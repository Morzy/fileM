import { useCallback, useEffect, useRef, useState } from 'react';
import MetadataEditor, { makeDraft, readDraft, type Draft } from './components/MetadataEditor';
import IndexedFilesPanel from './components/IndexedFilesPanel';
import ScanProgress from './components/ScanProgress';
import AddRecordDialog from './components/AddRecordDialog';
import SettingsPage from './pages/SettingsPage';
import type { AppSnapshot, Asset, Category, FileTask, LegacyRecord, PreparedImport, SearchPage, SearchHit, IndexedFile } from './types/ipc';
type Page = 'library' | 'legacy' | 'settings';
interface QueueItem extends PreparedImport {
  skipImageIndex: boolean;
  taskId?: string;
  id: string;
  libraryId: number;
  draft: Draft;
  categoryEdited: boolean;
  status: 'ready' | 'working' | 'done' | 'error';
  error?: string;
  assetId?: number;
}
const stageNames: Record<FileTask['stage'], string> = {
  planned: '准备目标',
  'target-created': '复制与校验',
  ready: '等待提交',
  committed: '已归档',
  'pending-cleanup': '源文件待清理',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
  'needs-review': '需要检查'
};
const stateNames = {
  active: '可用',
  missing: '文件缺失',
  'pending-cleanup': '源文件待清理',
  deleted: '已删除'
};
const sizeText = (n: number) => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
// 展示资料搜索、纯名称记录的添加与删除及导入流程，区分文件归档和文件夹原地索引。
export default function App() {
  // 准备搜索、详情及导入队列状态，供各页面共享。
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null),
    [page, setPage] = useState<Page>('library'),
    [error, setError] = useState(''),
    [working, setWorking] = useState(false);
  const [term, setTerm] = useState(''),
    [scope, setScope] = useState('all'),
    [category, setCategory] = useState(''),
    [company, setCompany] = useState(''),
    [companies, setCompanies] = useState<string[]>([]),
    [offset, setOffset] = useState(0),
    [includeDeleted, setIncludeDeleted] = useState(false),
    [regex, setRegex] = useState(false);
  const [results, setResults] = useState<SearchPage>({
      rows: [],
      total: 0,
    }),
    [legacy, setLegacy] = useState<{
      rows: LegacyRecord[];
      total: number;
    }>({
      rows: [],
      total: 0,
    }),
    [loading, setLoading] = useState(false),
    [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<SearchHit | null>(null),
    [draft, setDraft] = useState<Draft>(makeDraft()),
    [fileName, setFileName] = useState(''),
    [detailCategory, setDetailCategory] = useState(0),
    [deleteConfirm, setDeleteConfirm] = useState(false);
  const [queue, setQueue] = useState<QueueItem[]>([]),
    [queueId, setQueueId] = useState(''),
    [showQueue, setShowQueue] = useState(false),
    [activeTask, setActiveTask] = useState<FileTask | null>(null);
  const [createOpen, setCreateOpen] = useState(false),
    [root, setRoot] = useState(''),
    [libraryName, setLibraryName] = useState(''),
    [categoryOpen, setCategoryOpen] = useState(false),
    [categoryName, setCategoryName] = useState(''),
    [newCategoryLibrary, setNewCategoryLibrary] = useState(0);
  const [recordOpen, setRecordOpen] = useState(false);
  const [context, setContext] = useState<{
      x: number;
      y: number;
      asset: SearchHit;
    } | null>(null),
    [dragging, setDragging] = useState(false);
  const [filesPanel, setFilesPanel] = useState<{
    asset: Asset;
    term: string;
    regex?: boolean;
  } | null>(null);
  const searchError = useRef('');
  const searchVersion = useRef(0),
    selectionVersion = useRef(0);
  const busy = working || !!snapshot?.busy;
  const refresh = useCallback(async () => {
    try {
      const s = await window.electronAPI.snapshot();
      setSnapshot(s);
      if (s.error) {setError(s.error);}
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(
    // 订阅任务状态，扫描进度只更新界面，避免频繁读取完整快照。
    () => {
      // 加载初始快照，并定期同步后台状态。
      void refresh();
      const timer = setInterval(() => void refresh(), 5000);
      const unsubscribe = window.electronAPI.onTask(
        // 接收扫描统计，只有任务结束或非扫描事件才刷新快照。
        (t) => {
          // 累计进度通过本地状态即时展示，不额外触发目录检查。
          setActiveTask(t);
          if (!t.scanProgress || ['done', 'failed', 'cancelled'].includes(t.stage)) {void refresh();}
        },
      );
      // 组件卸载时释放定时器和任务订阅。
      return (
        // 解除后台任务监听并停止定期检查。
        () => {
          // 防止组件卸载后继续刷新状态。
          clearInterval(timer);
          unsubscribe();
        }
      );
    },
    [refresh],
  );
  useEffect(() => {
    void window.electronAPI
      .companies()
      .then(setCompanies)
      .catch(() => {});
  }, [snapshot?.storage.totalRecords, revision]);
  useEffect(() => {
    const version = ++searchVersion.current;
    if (!snapshot?.storage.ready || snapshot.error || page === 'settings') {return;}
    setLoading(true);
    const timer = setTimeout(() => {
      const request =
        page === 'legacy'
          ? window.electronAPI.legacy(term, 50, offset).then((r) => {
              if (version === searchVersion.current) {setLegacy(r);}
            })
          : window.electronAPI
              .search({
                term,
                libraryId: scope === 'all' ? undefined : Number(scope),
                category,
                company,
                limit: 50,
                offset,
                includeDeleted,
                regex,
              })
              .then((r) => {
                if (version === searchVersion.current) {
                  setResults(r);
                  const previous = searchError.current;
                  searchError.current = '';
                  setError((current) => (current === previous ? '' : current));
                }
              });
      void request
        .catch((e) => {
          if (version === searchVersion.current) {
            searchError.current = e.message;
            setError(e.message);
          }
        })
        .finally(() => {
          if (version === searchVersion.current) {setLoading(false);}
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      searchVersion.current++;
    };
  }, [
    term,
    scope,
    category,
    company,
    offset,
    includeDeleted,
    regex,
    page,
    revision,
    snapshot?.storage.ready,
  ]);

  async function run(work: () => Promise<void>) {
    setWorking(true);
    setError('');
    try {
      await work();
      setRevision((r) => r + 1);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
      await refresh();
    } finally {
      setWorking(false);
    }
  }

  function select(a: SearchHit) {
    selectionVersion.current++;
    setSelected(a);
    setDraft(makeDraft(a));
    setFileName(a.fileName);
    setDetailCategory(a.categoryId);
    setDeleteConfirm(false);
  }

  async function detail(id: number) {
    const version = ++selectionVersion.current;
    try {
      const a = await window.electronAPI.asset(id);
      if (version === selectionVersion.current) {select(a);}
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const currentLibrary = snapshot?.libraries.find((l) => l.id === snapshot.currentLibraryId);
  const queueItem = queue.find((q) => q.id === queueId) || queue.find((q) => q.status !== 'done');

  async function enqueue(paths: string[]) {
    if (!paths.length) {return;}
    if (!currentLibrary) {
      setError('请先设置当前资料库再导入文件');
      setCreateOpen(true);
      return;
    }
    if (!currentLibrary.available) {
      setError('当前资料库不可用，请检查目录或切换资料库');
      return;
    }
    await run(async () => {
      const prepared = await window.electronAPI.prepareImport(currentLibrary.id, paths);
      const additions: QueueItem[] = [];
      for (const p of prepared) {
        if (p.existing) {
          select(p.existing);
          continue;
        }
        additions.push({
          ...p,
          id: crypto.randomUUID(),
          libraryId: currentLibrary.id,
          draft: makeDraft(),
          categoryEdited: false,
          skipImageIndex: false,
          status: 'ready',
        });
      }
      setQueue((current) => [
        ...current,
        ...additions.filter(
          (a) => !current.some((q) => q.source === a.source && q.status !== 'done'),
        ),
      ]);
      if (additions.length) {
        setQueueId(additions[0].id);
        setShowQueue(true);
      }
    });
  }

  function updateQueue(id: string, update: (q: QueueItem) => QueueItem) {
    setQueue((current) => current.map((q) => (q.id === id ? update(q) : q)));
  }

  // 校验队列信息并开始导入，完成后将实际容量同步回队列。
  async function commitQueue(q: QueueItem) {
    // 先解析用户填写的信息，输入错误时不启动扫描或文件移动。
    let value;
    try {
      value = readDraft(q.draft);
    } catch (e) {
      // 保留队列草稿，供用户修正无效信息。
      setError((e as Error).message);
      return;
    }
    const taskId = crypto.randomUUID();
    // 清除上一任务的进度，关联当前队列项和新任务。
    setActiveTask(null);
    updateQueue(q.id, (current) => ({
      ...current,
      status: 'working',
      taskId,
      error: undefined,
    }));
    await run(
      // 提交导入并在成功后展示最终容量，失败时允许重试。
      async () => {
        // 等待后台扫描和原子提交；扫描进度通过任务事件实时更新。
        try {
          const a = await window.electronAPI.importFile(
            taskId,
            q.libraryId,
            q.source,
            q.categoryId,
            value,
            q.kind === 'directory'
              ? {
                  skipImageIndex: q.skipImageIndex,
                }
              : undefined,
          );
          // 完成导入后保存真实容量，不再显示准备阶段的未知大小。
          updateQueue(
            q.id,
            // 将已提交资料的信息回写到队列项。
            (current) => {
              // 保留草稿与来源，并更新完成状态和容量。
              return { ...current, status: 'done', assetId: a.id, size: a.size };
            },
          );
          select(a);
          const next = queue.find((item) => item.id !== q.id && item.status !== 'done');
          if (next) {setQueueId(next.id);}
        } catch (e) {
          // 导入失败保留来源和草稿，用户可以检查原因后重试。
          updateQueue(q.id, (current) => ({
            ...current,
            status: 'error',
            error: (e as Error).message,
          }));
          throw e;
        }
      },
    );
  }

  // 重新扫描选中的文件夹，更新详情和已打开的内部文件列表。
  async function rescanFolder(a: Asset): Promise<void> {
    // 清除旧任务统计，避免重新扫描时显示上一次的数量。
    setActiveTask(null);
    await run(
      // 后台扫描成功后刷新当前资料与内部文件列表。
      async () => {
        // 只有扫描完整成功后才使用新的资料容量和索引结果。
        const updated = await window.electronAPI.refreshFolderIndex(a.id);
        select(updated);
        setFilesPanel(
          // 保持列表的搜索条件，并替换资料以重新读取内部索引。
          (current) => {
            // 只更新本次扫描对应的列表，避免替换其他文件夹。
            return current?.asset.id === updated.id ? { ...current, asset: updated } : current;
          },
        );
      },
    );
  }

  function suggestCategory(
    name: string,
    categories: Category[],
    set: (id: number) => void,
    edited: boolean,
  ) {
    const c = categories.find((c) => c.name === name);
    if (!c) {
      setError('模型建议了未知分类“' + name + '”，请选择已有分类或使用“新增分类”显式创建');
      return;
    }
    if (!edited) {set(c.id);}
  }

  const categoriesFor = (id: number): Category[] =>
    snapshot?.categories.filter((c) => c.libraryId === id) || [];

  // 打开当前资料库的文件名记录表单。
  function startRecord() {
    // 已登记的资料库即可保存记录，不依赖实际目录在线。
    if (currentLibrary && !busy) {setRecordOpen(true);}
  }

  // 关闭手动记录表单，清除本次表单输入。
  function closeRecord() {
    // 卸载表单后下次添加将使用空白名称。
    setRecordOpen(false);
  }

  // 保存历史文件名并展示对应搜索结果，便于确认记录已写入。
  async function saveRecord(categoryId: number, name: string) {
    // 保存期间锁定其他操作，确保记录归属不会被切换。
    if (!currentLibrary || busy) {throw new Error('请先选择资料库并等待当前操作完成');}
    setWorking(true);
    setError('');
    try {
      // 直接提交名称，不进入导入队列或访问文件路径。
      const record = await window.electronAPI.addRecord(currentLibrary.id, categoryId, name);
      // 清除旧筛选并展示新记录，避免保存后被现有公司或分类条件隐藏。
      setPage('library');
      setScope(String(record.libraryId));
      setTerm(record.fileName);
      setCategory('');
      setCompany('');
      setRegex(false);
      setOffset(0);
      select(record);
      // 更新搜索结果与本地记录数量。
      setRevision(
        // 触发搜索重新读取已保存的名称。
        (value) => {
          // 递增版本以刷新相同搜索词的结果。
          return value + 1;
        });
      await refresh();
    } finally {
      // 保存失败由表单显示错误，同时解锁界面。
      setWorking(false);
    }
  }

  async function open(a: Asset, locate = false) {
    try {
      await (locate ? window.electronAPI.locateAsset(a.id) : window.electronAPI.openAsset(a.id));
    } catch (e) {
      setError((e as Error).message);
      setRevision((r) => r + 1);
      await detail(a.id);
      await refresh();
    }
  }

  async function openIndexed(file: IndexedFile, locate = false) {
    try {
      await (locate
        ? window.electronAPI.locateIndexedFile(file.id)
        : window.electronAPI.openIndexedFile(file.id));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const total = page === 'legacy' ? legacy.total : results.total;
  // 将实时任务统计合并到持久化任务列表，队列收起后仍能看到扫描进度。
  const displayTasks =
    snapshot?.tasks.map(
      // 活跃任务使用最新通知，其余任务保留快照状态。
      (task) => {
        // 按任务 ID 合并，避免显示另一个文件夹的统计。
        return activeTask?.id === task.id ? activeTask : task;
      },
    ) || [];
  // 根据资料存储方式显示实际位置、导入提示和移除索引操作。
  return (
    <div
      className="app"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {setDragging(false);}
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const paths = Array.from(e.dataTransfer.files)
          .map((f) => window.electronAPI.pathForFile(f))
          .filter(Boolean);
        if (!busy) {void enqueue(paths);}
      }}
    >
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-symbol">F</span>
          <div>
            <strong>FileM</strong>
            <small>本地资料库</small>
          </div>
        </div>
        <label className="library-selector">
          当前资料库
          <select
            aria-label="当前资料库"
            disabled={busy}
            value={snapshot?.currentLibraryId || ''}
            onChange={(e) =>
              void run(async () => {
                await window.electronAPI.switchLibrary(Number(e.target.value));
              })
            }
          >
            <option
              value=""
              disabled
            >
              选择资料库
            </option>
            {snapshot?.libraries.map((l) => (
              <option
                key={l.id}
                value={l.id}
              >
                {l.name}
                {l.available ? '' : '（不可用）'}
              </option>
            ))}
          </select>
        </label>
        <button
          className="sidebar-button"
          disabled={busy}
          onClick={() => {
            setCreateOpen(true);
            setRoot('');
            setLibraryName('');
          }}
        >
          ＋ 登记资料库
        </button>
        <nav>
          <button
            className={page === 'library' ? 'active' : ''}
            onClick={() => {
              setPage('library');
              setOffset(0);
            }}
          >
            资料搜索<span>{snapshot?.storage.totalRecords.toLocaleString()}</span>
          </button>
          <button
            className={page === 'legacy' ? 'active' : ''}
            onClick={() => {
              setPage('legacy');
              setOffset(0);
            }}
          >
            旧索引<span>{snapshot?.storage.legacyRecords.toLocaleString()}</span>
          </button>
          <button
            className={page === 'settings' ? 'active' : ''}
            onClick={() => setPage('settings')}
          >
            设置
          </button>
        </nav>
        <div className="sidebar-section">
          <div className="row between">
            <small>分类</small>
            <button
              title="新增分类"
              disabled={busy || !currentLibrary?.available}
              onClick={() => {
                setNewCategoryLibrary(currentLibrary!.id);
                setCategoryOpen(true);
                setCategoryName('');
              }}
            >
              ＋
            </button>
          </div>
          <button
            className={'category-button ' + (!category ? 'selected' : '')}
            onClick={() => {
              setCategory('');
              setOffset(0);
              setPage('library');
            }}
          >
            全部分类
          </button>
          {[
            ...new Set(
              (scope === 'all'
                ? snapshot?.categories
                : snapshot?.categories.filter((c) => c.libraryId === Number(scope))
              )?.map((c) => c.name),
            ),
          ].map((n) => (
            <button
              key={n}
              className={'category-button ' + (category === n ? 'selected' : '')}
              onClick={() => {
                setCategory(n);
                setOffset(0);
                setPage('library');
              }}
            >
              {n}
            </button>
          ))}
        </div>
        <div className="sidebar-bottom">
          <button onClick={() => setShowQueue(true)}>
            导入队列 <span>{queue.filter((q) => q.status !== 'done').length}</span>
          </button>
          <small className={snapshot?.storage.ready ? 'success' : 'error'}>
            {snapshot?.storage.ready ? '● 本地存储已就绪' : '● 本地存储不可用'}
          </small>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div>
            <h1>{page === 'library' ? '资料搜索' : page === 'legacy' ? '旧索引' : '资料库设置'}</h1>
            <p>
              {page === 'library'
                ? '跨资料库查找资料，双击打开文件或文件夹'
                : page === 'legacy'
                  ? '原扫描记录只读保留，选择文件后可进入新导入流程'
                  : '管理本地存储与可选模型服务'}
            </p>
          </div>
          <div className="row">
            <button
              className="primary"
              disabled={busy || !currentLibrary?.available}
              onClick={() => {
                void window.electronAPI
                  .selectFiles()
                  .then(enqueue)
                  .catch((e) => setError(e.message));
              }}
            >
              ＋ 导入文件
            </button>
            <button
              disabled={busy || !currentLibrary?.available}
              onClick={() => {
                void window.electronAPI
                  .selectFolder()
                  .then((p) => (p ? enqueue([p]) : undefined))
                  .catch((e) => setError(e.message));
              }}
            >
              导入文件夹
            </button>
            <button
              disabled={busy || !currentLibrary || !snapshot?.storage.ready || !!snapshot.error}
              onClick={startRecord}
            >
              添加记录
            </button>
          </div>
        </header>
        {error && (
          <div
            className="global-error"
            role="alert"
          >
            <span>{error}</span>
            <button
              aria-label="关闭提示"
              onClick={() => setError('')}
            >
              ×
            </button>
          </div>
        )}
        {!snapshot ? (
          <div className="empty">正在读取本地资料库…</div>
        ) : !snapshot.storage.ready || snapshot.error ? (
          <div className="empty">
            <h2>本地数据不可用</h2>
            <p>{snapshot.error || snapshot.storage.error}</p>
            <code>{snapshot.storage.dataPath}</code>
            <button onClick={() => void refresh()}>重新检查</button>
          </div>
        ) : !snapshot.libraries.length && page !== 'legacy' && page !== 'settings' ? (
          <div className="empty">
            <div className="empty-icon">＋</div>
            <h2>建立你的第一个资料库</h2>
            <p>选择一个空目录，再导入文件并填写资料信息。</p>
            <button
              className="primary"
              onClick={() => setCreateOpen(true)}
            >
              设置资料库根目录
            </button>
          </div>
        ) : page === 'settings' ? (
          <SettingsPage
            snapshot={snapshot}
            refresh={refresh}
            onError={setError}
          />
        ) : (
          <>
            <div className="search-toolbar">
              <input
                className="search-input"
                aria-label="搜索资料"
                placeholder="搜索文件名、标题、公司、标签或原文…"
                value={term}
                onChange={(e) => {
                  setTerm(e.target.value);
                  setOffset(0);
                }}
              />
              {page === 'library' && (
                <>
                  <select
                    aria-label="搜索资料库范围"
                    value={scope}
                    onChange={(e) => {
                      setScope(e.target.value);
                      setOffset(0);
                    }}
                  >
                    <option value="all">全部资料库</option>
                    {snapshot.libraries.map((l) => (
                      <option
                        key={l.id}
                        value={l.id}
                      >
                        {l.name}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="公司筛选"
                    value={company}
                    onChange={(e) => {
                      setCompany(e.target.value);
                      setOffset(0);
                    }}
                  >
                    <option value="">全部公司</option>
                    {companies.map((c) => (
                      <option
                        key={c}
                        value={c}
                      >
                        {c}
                      </option>
                    ))}
                  </select>
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={includeDeleted}
                      onChange={(e) => {
                        setIncludeDeleted(e.target.checked);
                        setOffset(0);
                      }}
                    />
                    含已删除
                  </label>
                  <label className="checkbox">
                    <input
                      aria-label="正则搜索"
                      type="checkbox"
                      checked={regex}
                      onChange={(e) => {
                        setRegex(e.target.checked);
                        setOffset(0);
                      }}
                    />
                    正则
                  </label>
                </>
              )}
            </div>
            <div className="content-split">
              <section className="results-pane">
                <div className="result-summary">
                  <span>
                    {loading ? '搜索中…' : total.toLocaleString() + ' 个结果'}
                    {category && page === 'library' ? ' · ' + category : ''}
                  </span>
                  <button
                    onClick={() => {
                      setRevision((r) => r + 1);
                      void refresh();
                    }}
                  >
                    刷新
                  </button>
                </div>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>资料 / 标题</th>
                        <th>{page === 'legacy' ? '原分类' : '资料库 / 分类'}</th>
                        <th>{page === 'legacy' ? '扫描时间' : '公司'}</th>
                        <th>{page === 'legacy' ? '导入' : '大小 / 状态'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {page === 'legacy'
                        ? legacy.rows.map((r) => (
                            <tr key={r.id}>
                              <td>
                                <strong>{r.fileName}</strong>
                                <small>{r.filePath}</small>
                              </td>
                              <td>{r.type}</td>
                              <td>{r.scannedAt.slice(0, 10)}</td>
                              <td>
                                <button
                                  disabled={busy || !currentLibrary?.available}
                                  onClick={() => void enqueue([r.filePath])}
                                >
                                  导入
                                </button>
                              </td>
                            </tr>
                          ))
                        : results.rows.map(
                          // 展示搜索资料，纯记录只支持查看名称与归属。
                          (a) => {
                            // 按存储方式隐藏实际文件行为。
                            return (
                            <tr
                              key={a.id}
                              tabIndex={0}
                              className={selected?.id === a.id ? 'selected' : ''}
                              onClick={() => select(a)}
                              onDoubleClick={
                                // 双击只打开关联实际文件的资料。
                                () => {
                                  // 纯记录保持在搜索详情中，不请求文件路径。
                                  if (a.storageMode !== 'record') {void open(a);}
                                }}
                              onKeyDown={
                                // 回车只对关联文件的资料触发打开。
                                (e) => {
                                // 排除纯记录及行内控件产生的回车事件。
                                if (a.storageMode !== 'record' && e.key === 'Enter' && e.target === e.currentTarget) {void open(a);}
                              }}
                              onContextMenu={
                                // 文件资料提供右键操作，纯记录仅展示搜索详情。
                                (e) => {
                                // 阻止默认菜单，并排除纯记录的文件操作入口。
                                e.preventDefault();
                                select(a);
                                if (a.storageMode === 'record') {setContext(null); return;}
                                setContext({
                                  x: Math.min(e.clientX, window.innerWidth - 220),
                                  y: Math.min(e.clientY, window.innerHeight - 310),
                                  asset: a,
                                });
                              }}
                            >
                              <td>
                                <strong>{a.title || a.fileName}</strong>
                                <small>
                                  {a.storageMode === 'record' ? '仅记录 · ' : a.kind === 'directory' ? '文件夹 · ' : ''}
                                  {a.fileName}
                                </small>
                                {!!a.matchedFileCount && (
                                  <div className="file-match-preview">
                                    <span>命中 {a.matchedFileCount} 个内部文件</span>
                                    {a.matchedFiles?.slice(0, 3).map((file) => (
                                      <code key={file.id}>{file.relativePath}</code>
                                    ))}
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setFilesPanel({
                                          asset: a,
                                          term,
                                          regex,
                                        });
                                      }}
                                      onDoubleClick={(e) => e.stopPropagation()}
                                    >
                                      查看命中文件
                                    </button>
                                  </div>
                                )}
                              </td>
                              <td>
                                {a.libraryName}
                                <small>
                                  {a.categoryName}
                                  {snapshot.libraries.find((l) => l.id === a.libraryId)?.available
                                    ? ''
                                    : ' · 库不可用'}
                                </small>
                              </td>
                              <td>{a.company || '—'}</td>
                              <td>
                                {a.storageMode === 'record' ? '—' : sizeText(a.size)}
                                <small className={a.state === 'active' ? '' : 'warning'}>
                                  {a.storageMode === 'record' ? '仅供搜索' : stateNames[a.state]}
                                </small>
                              </td>
                            </tr>
                          );
                          })}
                    </tbody>
                  </table>
                  {!loading && !total && (
                    <div className="empty compact">
                      <h3>没有找到文件</h3>
                      <p>调整搜索条件，或拖拽文件到窗口开始导入。</p>
                    </div>
                  )}
                </div>
                <footer className="pagination">
                  <span>
                    {total ? offset + 1 : 0}–{Math.min(offset + 50, total)} /{' '}
                    {total.toLocaleString()}
                  </span>
                  <div className="row">
                    <button
                      disabled={offset === 0 || loading}
                      onClick={() => setOffset(Math.max(0, offset - 50))}
                    >
                      上一页
                    </button>
                    <button
                      disabled={offset + 50 >= total || loading}
                      onClick={() => setOffset(offset + 50)}
                    >
                      下一页
                    </button>
                  </div>
                </footer>
              </section>
              {page === 'library' && (
                <aside className="detail-pane">
                  {selected ? (
                    <>
                      <div className="detail-heading">
                        <small>
                          {selected.libraryName} / {selected.categoryName}
                        </small>
                        <h2>{selected.title || selected.fileName}</h2>
                        <code>
                          {selected.storageMode === 'record' ? selected.fileName : selected.storageMode === 'reference'
                            ? selected.sourcePath
                            : selected.relativePath}
                        </code>
                        <p>
                          {selected.storageMode === 'record' ? '仅记录 · 仅供搜索' : <>{selected.storageMode === 'reference'
                            ? '文件夹原地索引 · '
                            : selected.kind === 'directory'
                              ? '文件夹 · '
                              : ''}
                          {sizeText(selected.size)} · {stateNames[selected.state]}</>}
                        </p>
                        {selected.storageMode === 'record' && <p>记录时间：{selected.importedAt.slice(0, 10)}。此文件曾经出现过，未关联实际文件。</p>}
                      </div>
                      {selected.storageMode === 'record' && (
                        <button
                          className="danger"
                          disabled={busy}
                          onClick={
                            // 打开纯名称记录的删除确认，不触发文件操作。
                            () => {
                              // 用户确认后才从本地存储中移除记录。
                              setDeleteConfirm(true);
                            }
                          }
                        >
                          删除记录
                        </button>
                      )}
                      {selected.storageMode !== 'record' && <>
                      <div className="row">
                        <button
                          disabled={busy || selected.state === 'deleted'}
                          onClick={() => void open(selected)}
                        >
                          {selected.kind === 'directory' ? '打开文件夹' : '打开'}
                        </button>
                        <button
                          disabled={busy || selected.state === 'deleted'}
                          onClick={() => void open(selected, true)}
                        >
                          定位
                        </button>
                      </div>
                      {selected.kind === 'directory' && (
                        <section className="folder-index-controls">
                          {selected.skipImageIndex && (
                            <p className="hint">
                              此文件夹已跳过图片索引，更新内部索引时继续使用该设置。
                            </p>
                          )}
                          {!!selected.matchedFileCount && (
                            <>
                              <h3>命中的内部文件</h3>
                              {selected.matchedFiles?.map((file) => (
                                <div
                                  className="detail-file-match"
                                  key={file.id}
                                >
                                  <code>{file.relativePath}</code>
                                  <div className="row">
                                    <button
                                      disabled={busy || selected.state === 'deleted'}
                                      onClick={() => void openIndexed(file)}
                                    >
                                      打开文件
                                    </button>
                                    <button
                                      disabled={busy || selected.state === 'deleted'}
                                      onClick={() => void openIndexed(file, true)}
                                    >
                                      定位文件
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </>
                          )}
                          <div className="row">
                            <button
                              onClick={() =>
                                setFilesPanel({
                                  asset: selected,
                                  term: selected.matchedFileCount ? term : '',
                                  regex,
                                })
                              }
                            >
                              {selected.matchedFileCount
                                ? '全部命中文件（' + selected.matchedFileCount + '）'
                                : '查看内部文件索引'}
                            </button>
                            <button
                              disabled={busy || selected.state === 'deleted'}
                              onClick={
                                // 扫描选中文件夹并同步新增、删除或改名的内部文件。
                                () => {
                                  // 后台扫描期间通过任务通知展示累计统计。
                                  void rescanFolder(selected);
                                }
                              }
                            >
                              重新扫描
                            </button>
                          </div>
                          <p className="hint">
                            后续添加、删除或改名文件后，点击“重新扫描”更新搜索索引。
                          </p>
                          {busy &&
                            activeTask?.assetId === selected.id &&
                            activeTask.scanProgress && (
                              <p>
                                <ScanProgress progress={activeTask.scanProgress} />
                              </p>
                            )}
                        </section>
                      )}
                      <MetadataEditor
                        key={selected.id}
                        draft={draft}
                        onChange={(update) => setDraft(update)}
                        fileName={selected.fileName}
                        categories={categoriesFor(selected.libraryId)}
                        disabled={busy}
                        onCategory={(name) => {
                          if (!categoriesFor(selected.libraryId).some((c) => c.name === name))
                            {setError(
                              '模型建议分类“' +
                                name +
                                '”，请通过新增分类显式创建；信息分析不会移动文件',
                            );}
                        }}
                      />
                      <button
                        className="primary full"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            select(
                              await window.electronAPI.editAsset(selected.id, readDraft(draft)),
                            );
                          })
                        }
                      >
                        保存信息
                      </button>
                      <div className="file-controls">
                        <h3>
                          {selected.storageMode === 'reference' ? '索引名称与分类' : '文件位置'}
                        </h3>
                        <label>
                          {selected.storageMode === 'reference' ? '显示名称' : '文件名'}
                          <input
                            value={fileName}
                            onChange={(e) => setFileName(e.target.value)}
                            disabled={busy}
                          />
                        </label>
                        <label>
                          分类
                          <select
                            value={detailCategory}
                            onChange={(e) => setDetailCategory(Number(e.target.value))}
                            disabled={busy}
                          >
                            {categoriesFor(selected.libraryId).map((c) => (
                              <option
                                value={c.id}
                                key={c.id}
                              >
                                {c.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          disabled={busy || selected.state === 'deleted'}
                          onClick={() =>
                            void run(async () => {
                              select(
                                await window.electronAPI.relocate(
                                  crypto.randomUUID(),
                                  selected.id,
                                  detailCategory,
                                  fileName,
                                ),
                              );
                            })
                          }
                        >
                          应用文件名和分类
                        </button>
                        <p className="hint">
                          {selected.storageMode === 'reference'
                            ? '修改名称和分类只更新索引记录，原文件夹保留在原位置。'
                            : '只保存信息不会移动文件。同名自动增加数字后缀。'}
                        </p>
                        <button
                          className="danger"
                          disabled={busy || selected.state === 'deleted'}
                          onClick={() => setDeleteConfirm(true)}
                        >
                          {selected.storageMode === 'reference' ? '移除索引' : '移入回收站'}
                        </button>
                      </div>
                      </>}
                    </>
                  ) : (
                    <div className="empty compact">
                      <h3>文件详情</h3>
                      <p>选择文件查看与编辑信息</p>
                    </div>
                  )}
                </aside>
              )}
            </div>
          </>
        )}
        {!!snapshot?.tasks.length && (
          <div className="task-strip">
            {[
              ...displayTasks.filter((t) => t.id === activeTask?.id),
              ...displayTasks.filter((t) => t.id !== activeTask?.id),
            ]
              .slice(0, 3)
              .map(
                // 展示任务状态及最新扫描统计，支持队列收起后继续查看进度。
                (t) => {
                  // 文件任务显示阶段，文件夹原地扫描显示累计统计。
                  return (
                    <div key={t.id}>
                      <span>
                        {t.asset.fileName} ·{' '}
                        {t.scanProgress && t.stage === 'planned'
                          ? '扫描并统计'
                          : stageNames[t.stage]}{' '}
                        {t.scanProgress && <ScanProgress progress={t.scanProgress} />}{' '}
                        {t.error && '：' + t.error}
                      </span>
                      <button
                        disabled={busy}
                        onClick={() => void run(() => window.electronAPI.retryTask(t.id))}
                      >
                        核验并重试
                      </button>
                      {busy && activeTask?.id === t.id && t.kind !== 'delete' && (
                        <button onClick={() => window.electronAPI.cancelTask(t.id)}>
                          取消操作
                        </button>
                      )}
                      {t.assetId && (
                        <button
                          onClick={() => {
                            void detail(t.assetId!);
                            setPage('library');
                          }}
                        >
                          查看文件
                        </button>
                      )}
                    </div>
                  );
                },
              )}
            {snapshot.tasks.length > 3 && (
              <small>另有 {snapshot.tasks.length - 3} 个待处理任务；处理后会继续显示。</small>
            )}
          </div>
        )}
      </div>
      {dragging && (
        <div className="drop-overlay">
          <strong>放入文件或文件夹，加入导入队列</strong>
          <span>{currentLibrary?.name || '请先建立资料库'}</span>
        </div>
      )}
      {context && context.asset.storageMode !== 'record' && (
        <div
          className="context-backdrop"
          onClick={() => setContext(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setContext(null);
          }}
        >
          <div
            className="context-menu"
            role="menu"
            style={{
              left: context.x,
              top: context.y,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {[
              context.asset.kind === 'directory' ? '打开文件夹' : '打开',
              '在资源管理器 / Finder 中定位',
              context.asset.storageMode === 'reference' ? '修改显示名称' : '重命名',
              '修改信息',
              '换分类',
              context.asset.storageMode === 'reference' ? '移除索引' : '删除',
            ].map((label, i) => (
              <button
                role="menuitem"
                key={label}
                disabled={busy || (context.asset.state === 'deleted' && i !== 3)}
                onClick={() => {
                  const a = context.asset;
                  select(a);
                  setContext(null);
                  if (i < 2) {void open(a, i === 1);}
                  else if (i === 5) {setDeleteConfirm(true);}
                  else {
                    setTimeout(
                      () =>
                        document
                          .querySelector<HTMLInputElement>(
                            i === 2
                              ? '.file-controls input'
                              : i === 4
                                ? '.file-controls select'
                                : '.metadata-form input',
                          )
                          ?.focus(),
                      0,
                    );
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
      {filesPanel && (
        <IndexedFilesPanel
          key={filesPanel.asset.id}
          onRescan={
            // 从内部文件列表直接重新扫描对应文件夹。
            () => {
              // 保留列表条件，扫描成功后刷新当前结果。
              void rescanFolder(filesPanel.asset);
            }
          }
          scanProgress={
            busy && activeTask?.assetId === filesPanel.asset.id
              ? activeTask.scanProgress
              : undefined
          }
          asset={filesPanel.asset}
          initialTerm={filesPanel.term}
          initialRegex={filesPanel.regex}
          busy={busy}
          onClose={() => setFilesPanel(null)}
        />
      )}
      {recordOpen && currentLibrary && <AddRecordDialog library={currentLibrary} categories={categoriesFor(currentLibrary.id)} busy={busy} onSave={saveRecord} onClose={closeRecord} />}
      {createOpen && (
        <div className="modal-backdrop">
          <section className="modal small">
            <h2>登记资料库</h2>
            <p>新资料库使用空目录。已登记的目录可直接重新打开。</p>
            <label>
              根目录
              <div className="input-actions">
                <input
                  value={root}
                  onChange={(e) => setRoot(e.target.value)}
                  placeholder="选择目录"
                />
                <button
                  disabled={busy}
                  onClick={() => {
                    void window.electronAPI
                      .selectFolder()
                      .then((p) => {
                        if (p) {setRoot(p);}
                      })
                      .catch((e) => setError(e.message));
                  }}
                >
                  选择
                </button>
              </div>
            </label>
            <label>
              资料库名称
              <input
                value={libraryName}
                onChange={(e) => setLibraryName(e.target.value)}
                placeholder="默认使用目录名称"
              />
            </label>
            <p className="hint">文件归档：根目录 / 分类 / 文件；文件夹仅索引原位置</p>
            <div className="row">
              <button
                className="primary"
                disabled={busy || !root}
                onClick={() =>
                  void run(async () => {
                    await window.electronAPI.createLibrary(root, libraryName);
                    setCreateOpen(false);
                  })
                }
              >
                登记并使用
              </button>
              <button
                disabled={busy}
                onClick={() => setCreateOpen(false)}
              >
                关闭
              </button>
            </div>
            {error && <p className="error">{error}</p>}
          </section>
        </div>
      )}
      {categoryOpen && (
        <div className="modal-backdrop">
          <section className="modal small">
            <h2>新增分类</h2>
            <p>{snapshot?.libraries.find((l) => l.id === newCategoryLibrary)?.name}</p>
            <label>
              分类名称
              <input
                value={categoryName}
                onChange={(e) => setCategoryName(e.target.value)}
                autoFocus
              />
            </label>
            <div className="row">
              <button
                className="primary"
                disabled={busy || !categoryName}
                onClick={() =>
                  void run(async () => {
                    await window.electronAPI.addCategory(newCategoryLibrary, categoryName);
                    setCategoryOpen(false);
                  })
                }
              >
                新增
              </button>
              <button onClick={() => setCategoryOpen(false)}>关闭</button>
            </div>
            {error && <p className="error">{error}</p>}
          </section>
        </div>
      )}
      {deleteConfirm && selected && (
        <div className="modal-backdrop">
          <section className="modal small">
            <h2>{selected.storageMode === 'record' ? '删除记录' : selected.storageMode === 'reference' ? '移除文件夹索引' : '移入系统回收站'}</h2>
            <p>{selected.fileName}</p>
            <p>
              {selected.storageMode === 'record'
                ? '仅删除这条本地名称记录，不操作任何实际文件或文件夹。删除后无法在搜索中找到该记录。'
                : selected.storageMode === 'reference'
                ? '仅移除搜索索引，原文件夹及内部文件保留在原位置。可通过“含已删除”查看资料记录。'
                : '文件移入回收站后仍保留资料信息，可通过“含已删除”查看。'}
            </p>
            <div className="row">
              <button
                className="danger"
                disabled={busy}
                onClick={
                  // 确认删除后更新资料详情及搜索结果。
                  () => {
                    // 使用统一操作状态及错误展示，删除失败时保留确认窗口。
                    void run(
                      // 按资料类型删除并刷新或清除选中详情。
                      async () => {
                        // 业务层为纯记录只删除本地 JSONL 数据。
                        await window.electronAPI.deleteAsset(selected.id);
                        // 纯记录已经不存在，清除详情；文件资料继续显示保留的删除状态。
                        if (selected.storageMode === 'record') {
                          selectionVersion.current++;
                          setSelected(null);
                        } else {
                          await detail(selected.id);
                        }
                        // 删除成功后关闭确认窗口，由统一流程刷新搜索结果。
                        setDeleteConfirm(false);
                      });
                  }
                }
              >
                {selected.storageMode === 'record' ? '确认删除记录' : selected.storageMode === 'reference' ? '确认移除索引' : '确认移入回收站'}
              </button>
              <button
                disabled={busy}
                onClick={() => setDeleteConfirm(false)}
              >
                取消
              </button>
            </div>
            {error && <p className="error">{error}</p>}
          </section>
        </div>
      )}
      {showQueue && (
        <div className="modal-backdrop">
          <section className="modal import-modal">
            <div className="row between">
              <div>
                <h2>导入队列</h2>
                <p>单独文件移动归档；文件夹保留原位置，仅建立搜索索引</p>
              </div>
              <button onClick={() => setShowQueue(false)}>收起</button>
            </div>
            <div className="import-split">
              <aside className="queue-list">
                {queue.map(
                  // 为文件与文件夹分别展示归档和索引完成状态。
                  (q) => {
                    // 队列行展示来源名称、资料库和当前进度。
                    return (
                      <button
                        key={q.id}
                        className={queueItem?.id === q.id ? 'selected' : ''}
                        disabled={busy && q.id !== queueItem?.id}
                        onClick={() => setQueueId(q.id)}
                      >
                        <strong>{q.fileName}</strong>
                        <small>
                          {snapshot?.libraries.find((l) => l.id === q.libraryId)?.name} ·{' '}
                          {q.status === 'done'
                            ? q.kind === 'directory'
                              ? '已索引'
                              : '已归档'
                            : q.status === 'working'
                              ? '处理中'
                              : q.status === 'error'
                                ? '失败，可重试'
                                : '待填写'}
                        </small>
                      </button>
                    );
                  },
                )}
                {!queue.length && <p>拖拽或选择文件后显示在这里。</p>}
              </aside>
              <div className="queue-editor">
                {queueItem && (
                  <>
                    <h3>{queueItem.fileName}</h3>
                    <code>{queueItem.source}</code>
                    <p>
                      {queueItem.kind === 'directory'
                        ? '文件夹保留原位置，不移动或复制；索引各级内部文件名和路径 · '
                        : ''}
                      {queueItem.size === undefined
                        ? '容量将在确认导入后统计'
                        : sizeText(queueItem.size)}
                    </p>
                    {queueItem.status === 'done' ? (
                      <>
                        <p className="success">
                          {queueItem.kind === 'directory'
                            ? '已索引，原文件夹保留在原位置'
                            : '已归档'}
                        </p>
                        <button
                          onClick={() => {
                            if (queueItem.assetId) {void detail(queueItem.assetId);}
                            setShowQueue(false);
                            setPage('library');
                          }}
                        >
                          查看详情
                        </button>
                      </>
                    ) : (
                      <>
                        <label>
                          归档分类
                          <div className="input-actions">
                            <select
                              value={queueItem.categoryId}
                              disabled={busy}
                              onChange={(e) =>
                                updateQueue(queueItem.id, (q) => ({
                                  ...q,
                                  categoryId: Number(e.target.value),
                                  categoryEdited: true,
                                }))
                              }
                            >
                              {categoriesFor(queueItem.libraryId).map((c) => (
                                <option
                                  key={c.id}
                                  value={c.id}
                                >
                                  {c.name}
                                </option>
                              ))}
                            </select>
                            <button
                              disabled={busy}
                              onClick={() => {
                                setNewCategoryLibrary(queueItem.libraryId);
                                setCategoryName('');
                                setCategoryOpen(true);
                              }}
                            >
                              新增分类
                            </button>
                          </div>
                        </label>
                        {queueItem.kind === 'directory' && (
                          <div className="folder-index-option">
                            <button
                              type="button"
                              className="index-toggle"
                              role="switch"
                              aria-label="跳过图片索引"
                              aria-checked={queueItem.skipImageIndex}
                              disabled={busy}
                              onClick={() =>
                                updateQueue(queueItem.id, (q) => ({
                                  ...q,
                                  skipImageIndex: !q.skipImageIndex,
                                }))
                              }
                            >
                              跳过图片索引：{queueItem.skipImageIndex ? '开启' : '关闭'}
                            </button>
                            <p className="hint">
                              适合相册。按扩展名识别图片；图片保留在原位置，开启后不加入内部文件索引，其他文件照常索引。
                            </p>
                          </div>
                        )}
                        <MetadataEditor
                          key={queueItem.id}
                          draft={queueItem.draft}
                          onChange={(update) =>
                            updateQueue(queueItem.id, (q) => ({
                              ...q,
                              draft: update(q.draft),
                            }))
                          }
                          fileName={queueItem.fileName}
                          categories={categoriesFor(queueItem.libraryId)}
                          disabled={busy}
                          onCategory={(name) =>
                            suggestCategory(
                              name,
                              categoriesFor(queueItem.libraryId),
                              (id) =>
                                updateQueue(queueItem.id, (q) =>
                                  q.categoryEdited
                                    ? q
                                    : {
                                        ...q,
                                        categoryId: id,
                                      },
                                ),
                              queueItem.categoryEdited,
                            )
                          }
                        />
                        {queueItem.error && <p className="error">{queueItem.error}</p>}
                        {queueItem.status === 'working' && queueItem.taskId && (
                          <div className="row">
                            <span>
                              {activeTask?.scanProgress && activeTask.id === queueItem.taskId ? (
                                <ScanProgress progress={activeTask.scanProgress} />
                              ) : activeTask ? (
                                stageNames[activeTask.stage]
                              ) : (
                                '准备资料…'
                              )}
                            </span>
                            <button
                              onClick={() => window.electronAPI.cancelTask(queueItem.taskId!)}
                            >
                              取消操作
                            </button>
                          </div>
                        )}
                        <div className="row">
                          <button
                            className="primary"
                            disabled={busy}
                            onClick={() => void commitQueue(queueItem)}
                          >
                            {queueItem.kind === 'directory' ? '确认并索引' : '确认并归档'}
                          </button>
                          <button
                            disabled={busy}
                            onClick={() =>
                              setQueue((q) => q.filter((item) => item.id !== queueItem.id))
                            }
                          >
                            移出队列
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
            {error && <p className="error">{error}</p>}
          </section>
        </div>
      )}
    </div>
  );
}
