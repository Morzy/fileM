import { useEffect, useState } from 'react';
import type { AppSnapshot, LLMConfig } from '../types/ipc';
interface Props {
  snapshot: AppSnapshot;
  refresh: () => Promise<void>;
  onError: (error: string) => void;
}
export default function SettingsPage({
  snapshot,
  refresh,
  onError
}: Props) {
  const [config, setConfig] = useState<LLMConfig | null>(null),
    [baseUrl, setBaseUrl] = useState(''),
    [model, setModel] = useState(''),
    [apiKey, setApiKey] = useState(''),
    [clearKey, setClearKey] = useState(false),
    [message, setMessage] = useState(''),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    void window.electronAPI.getLLMConfig().then(c => {
      setConfig(c);
      setBaseUrl(c.baseUrl);
      setModel(c.model);
    }).catch(e => onError(e.message));
  }, []);

  async function save() {
    setSaving(true);
    setMessage('');
    try {
      const c = await window.electronAPI.saveLLMConfig({
        baseUrl,
        model,
        apiKey: apiKey || undefined,
        clearKey
      });
      setConfig(c);
      setApiKey('');
      setClearKey(false);
      setMessage('配置已保存');
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return <div className="settings-content">
    <h2>设置</h2>
    <section className="card"><h3>本地数据</h3><p>资料信息以 JSONL 文本保存在本机，实际文件保存在各自的资料库目录中。</p><code>{snapshot.storage.dataPath}</code><p>{snapshot.storage.totalRecords.toLocaleString()} 个文件 · {snapshot.storage.legacyRecords.toLocaleString()} 条旧索引</p><button onClick={() => {
        void window.electronAPI.openDataDirectory().catch(e => onError(e.message));
      }}>打开数据目录</button></section>
    <section className="card"><h3>资料库状态</h3>{snapshot.libraries.map(l => <div className="library-status" key={l.id}><strong>{l.name}</strong><code>{l.root}</code><span className={l.available ? 'success' : 'error'}>{l.available ? '可用' : '不可用：' + l.error}</span></div>)}<button onClick={() => void refresh()}>重新检查</button></section>
    <section className="card"><h3>可选模型服务</h3><p>支持 OpenAI 兼容的云端或本机服务；所有文件管理功能均可手动使用。</p><label>Base URL<input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="http://localhost:1234/v1" /></label><label>模型名<input value={model} onChange={e => setModel(e.target.value)} /></label><label>API Key<input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={config?.hasKey ? '已设置；留空保留现有密钥' : '本机服务可留空'} autoComplete="off" /></label><label className="checkbox"><input type="checkbox" checked={clearKey} onChange={e => setClearKey(e.target.checked)} />清除已保存的密钥</label><p className="hint">{config?.keyStorage === 'encrypted' ? '密钥已由系统加密保存。' : config?.keyStorage === 'session' ? '系统加密不可用，密钥只保留在当前会话。' : '尚未设置密钥。'}</p><button className="primary" disabled={saving} onClick={() => void save()}>保存模型配置</button>{message && <span className="success"> {message}</span>}</section>
  </div>;
}
