import { useEffect, useState } from 'react';
import type { Asset, DirectoryScanProgress, IndexedFile, IndexedFilePage } from '../types/ipc';
import ScanProgress from './ScanProgress';
interface Props {
  asset: Asset;
  initialTerm: string;
  initialRegex?: boolean;
  busy: boolean;
  onClose: () => void;
  onRescan: () => void;
  scanProgress?: DirectoryScanProgress;
}
// 展示文件夹内部文件索引，并提供重新扫描入口和扫描期间的累计统计。
export default function IndexedFilesPanel({
  asset,
  initialTerm,
  initialRegex = false,
  busy,
  onClose,
  onRescan,
  scanProgress
}: Props) {
  // 保留列表搜索条件与分页状态，重新扫描后读取最新索引。
  const [term, setTerm] = useState(initialTerm),
    [regex, setRegex] = useState(initialRegex),
    [offset, setOffset] = useState(0),
    [page, setPage] = useState<IndexedFilePage>({
      rows: [],
      total: 0
    }),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  useEffect(
    // 资料或搜索条件变化时读取最新内部索引，并忽略已失效的响应。
    () => {
      // 新扫描结果更新资料对象后重新加载，保留用户当前搜索条件。
      let cancelled = false;
      setLoading(true);
      setError('');
      // 延迟请求以合并快速输入，避免为每次按键重复搜索。
      const timer = setTimeout(() => {
        void window.electronAPI.indexedFiles(asset.id, term, 50, offset, regex).then(page => {
          if (!cancelled) {setPage(page);}
        }).catch(e => {
          if (!cancelled) {setError(e.message);}
        }).finally(() => {
          if (!cancelled) {setLoading(false);}
        });
      }, 150);
      // 条件变化或面板关闭时忽略旧响应并释放计时器。
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [asset, term, offset, regex]);

  async function open(file: IndexedFile, locate = false) {
    setError('');
    try {
      await (locate ? window.electronAPI.locateIndexedFile(file.id) : window.electronAPI.openIndexedFile(file.id));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  // 原目录发生变化时允许用户重新扫描，并在列表中直接查看统计进度。
  return <div className="modal-backdrop"><section className="modal indexed-files-panel">
    <div className="row between"><div><h2>文件夹内文件</h2><p>{asset.libraryName} / {asset.categoryName} / {asset.fileName}</p></div><button onClick={onClose}>关闭</button></div>
    <input aria-label="搜索文件夹内文件" placeholder="按内部文件名或相对路径查找；留空查看全部" value={term} onChange={e => {
        setTerm(e.target.value);
        setOffset(0);
      }} /><label className="checkbox"><input type="checkbox" checked={regex} onChange={e => {
          setRegex(e.target.checked);
          setOffset(0);
        }} />正则搜索</label>
    <div className="row"><button disabled={busy || asset.state === 'deleted'} onClick={onRescan}>重新扫描</button>{scanProgress && <ScanProgress progress={scanProgress} />}</div>
    <p className="hint">内部文件支持系统打开和定位。后续添加、删除或改名文件后，点击“重新扫描”更新搜索索引，原文件夹保留在原位置。</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="indexed-file-list">{page.rows.map(file => <div className="indexed-file-row" key={file.id}><div><strong>{file.fileName}</strong><code>{file.relativePath}</code></div><div className="row"><button disabled={busy || asset.state === 'deleted'} onClick={() => void open(file)}>打开文件</button><button disabled={busy || asset.state === 'deleted'} onClick={() => void open(file, true)}>定位文件</button></div></div>)}{!loading && !page.total && <p>没有匹配的内部文件。可调整关键词，或更新该文件夹的内部文件索引。</p>}</div>
    <footer className="pagination"><span>{loading ? '搜索中…' : page.total + ' 个内部文件'}</span><div className="row"><button disabled={loading || !offset} onClick={() => setOffset(Math.max(0, offset - 50))}>上一页</button><button disabled={loading || offset + 50 >= page.total} onClick={() => setOffset(offset + 50)}>下一页</button></div></footer>
  </section></div>;
}
