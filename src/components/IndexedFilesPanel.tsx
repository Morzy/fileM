import { useEffect, useState } from 'react';
import type { Asset, IndexedFile, IndexedFilePage } from '../types/ipc';
interface Props {
  asset: Asset;
  initialTerm: string;
  initialRegex?: boolean;
  busy: boolean;
  onClose: () => void;
}
export default function IndexedFilesPanel({
  asset,
  initialTerm,
  initialRegex = false,
  busy,
  onClose
}: Props) {
  const [term, setTerm] = useState(initialTerm),
    [regex, setRegex] = useState(initialRegex),
    [offset, setOffset] = useState(0),
    [page, setPage] = useState<IndexedFilePage>({
      rows: [],
      total: 0
    }),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const timer = setTimeout(() => {
      void window.electronAPI.indexedFiles(asset.id, term, 50, offset, regex).then(page => {
        if (!cancelled) setPage(page);
      }).catch(e => {
        if (!cancelled) setError(e.message);
      }).finally(() => {
        if (!cancelled) setLoading(false);
      });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [asset.id, term, offset, regex]);

  async function open(file: IndexedFile, locate = false) {
    setError('');
    try {
      await (locate ? window.electronAPI.locateIndexedFile(file.id) : window.electronAPI.openIndexedFile(file.id));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return <div className="modal-backdrop"><section className="modal indexed-files-panel">
    <div className="row between"><div><h2>文件夹内文件</h2><p>{asset.libraryName} / {asset.categoryName} / {asset.fileName}</p></div><button onClick={onClose}>关闭</button></div>
    <input aria-label="搜索文件夹内文件" placeholder="按内部文件名或相对路径查找；留空查看全部" value={term} onChange={e => {
        setTerm(e.target.value);
        setOffset(0);
      }} /><label className="checkbox"><input type="checkbox" checked={regex} onChange={e => {
          setRegex(e.target.checked);
          setOffset(0);
        }} />正则搜索</label>
    <p className="hint">文件夹信息统一管理。内部文件支持系统打开和定位；在资源管理器修改后，可通过详情页“更新内部文件索引”刷新。</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="indexed-file-list">{page.rows.map(file => <div className="indexed-file-row" key={file.id}><div><strong>{file.fileName}</strong><code>{file.relativePath}</code></div><div className="row"><button disabled={busy || asset.state === 'deleted'} onClick={() => void open(file)}>打开文件</button><button disabled={busy || asset.state === 'deleted'} onClick={() => void open(file, true)}>定位文件</button></div></div>)}{!loading && !page.total && <p>没有匹配的内部文件。可调整关键词，或更新该文件夹的内部文件索引。</p>}</div>
    <footer className="pagination"><span>{loading ? '搜索中…' : page.total + ' 个内部文件'}</span><div className="row"><button disabled={loading || !offset} onClick={() => setOffset(Math.max(0, offset - 50))}>上一页</button><button disabled={loading || offset + 50 >= page.total} onClick={() => setOffset(offset + 50)}>下一页</button></div></footer>
  </section></div>;
}
