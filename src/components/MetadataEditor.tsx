import { useEffect, useRef, useState } from 'react';
import { emptyMetadata, type Category, type Metadata } from '../types/ipc';
import { mergeCandidate } from '../../electron/metadata';
export interface Draft {
  value: Metadata;
  extraText: string;
  tagsText: string;
}
export function makeDraft(value = emptyMetadata()): Draft {
  return {
    value,
    extraText: JSON.stringify(value.extra, null, 2),
    tagsText: value.tags.join(', ')
  };
}
export function readDraft(draft: Draft): Metadata {
  let extra: unknown;
  try {
    extra = JSON.parse(draft.extraText);
  } catch {
    throw new Error('扩展信息不是有效 JSON，请修正后保存');
  }
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {throw new Error('扩展信息必须是 JSON 对象');}
  return {
    ...draft.value,
    tags: draft.tagsText.split(/[,，]/).map(t => t.trim()).filter(Boolean),
    extra: extra as Record<string, unknown>
  };
}
interface Props {
  draft: Draft;
  onChange: (update: (current: Draft) => Draft) => void;
  fileName: string;
  categories: Category[];
  onCategory?: (name: string) => void;
  disabled?: boolean;
}
export default function MetadataEditor({
  draft,
  onChange,
  fileName,
  categories,
  onCategory,
  disabled
}: Props) {
  const [showPassword, setShowPassword] = useState(false),
    [analysis, setAnalysis] = useState(''),
    [error, setError] = useState('');
  const active = useRef('');
  useEffect(() => () => {
    if (active.current) {window.electronAPI.cancelAnalysis(active.current);}
  }, []);

  function field(key: keyof Metadata, value: string) {
    onChange(current => ({
      ...current,
      value: {
        ...current.value,
        [key]: value
      }
    }));
  }

  async function analyze() {
    try {
      readDraft(draft);
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    const id = crypto.randomUUID();
    active.current = id;
    setAnalysis(id);
    setError('');
    try {
      const candidate = await window.electronAPI.analyze(id, draft.value.rawText, fileName, categories.map(c => c.name));
      if (active.current !== id) {return;}
      onChange(current => {
        let original: Metadata;
        try {
          original = readDraft(current);
        } catch {
          return current;
        }
        const merged = mergeCandidate(original, candidate);
        return {
          ...current,
          value: merged,
          tagsText: original.tags.length ? current.tagsText : merged.tags.join(', '),
          extraText: JSON.stringify(merged.extra, null, 2)
        };
      });
      if (candidate.category) {onCategory?.(candidate.category);}
    } catch (e) {
      if (active.current === id) {setError((e as Error).message);}
    } finally {
      if (active.current === id) {
        active.current = '';
        setAnalysis('');
      }
    }
  }

  let invalidJson = false;
  try {
    readDraft(draft);
  } catch {
    invalidJson = true;
  }
  return <div className="metadata-form">
    <fieldset disabled={disabled}>
      <label>标题<input value={draft.value.title} onChange={e => field('title', e.target.value)} placeholder="独立于文件名" /></label>
      <label>公司<input value={draft.value.company} onChange={e => field('company', e.target.value)} placeholder="用于跨库搜索和筛选" /></label>
      <label>压缩包密码<div className="input-actions"><input type={showPassword ? 'text' : 'password'} value={draft.value.password} onChange={e => field('password', e.target.value)} autoComplete="off" /><button type="button" onClick={() => setShowPassword(!showPassword)}>{showPassword ? '隐藏' : '显示'}</button><button type="button" onClick={() => {
            void navigator.clipboard.writeText(draft.value.password).catch(e => setError(e.message));
          }}>复制</button></div></label>
      <label>标签<input value={draft.tagsText} onChange={e => onChange(current => ({
          ...current,
          tagsText: e.target.value
        }))} placeholder="用逗号分隔" /></label>
      <label>说明<textarea rows={3} value={draft.value.description} onChange={e => field('description', e.target.value)} /></label>
      <label>用户原文<textarea rows={5} value={draft.value.rawText} onChange={e => field('rawText', e.target.value)} placeholder="粘贴资料介绍；原文完整保留" /></label>
      <div className="row"><button type="button" disabled={!!analysis} onClick={() => void analyze()}>{analysis ? '正在分析…' : '用模型辅助填写'}</button>{analysis && <button type="button" onClick={() => window.electronAPI.cancelAnalysis(analysis)}>取消分析</button>}</div>
      <p className="hint">仅发送原文、文件名和分类名称。候选只补充空白字段，归档前可继续编辑。</p>
      <label>扩展信息（JSON 对象）<textarea className="code" rows={5} value={draft.extraText} onChange={e => onChange(current => ({
          ...current,
          extraText: e.target.value
        }))} aria-invalid={invalidJson} /></label>
      {invalidJson && <p className="error" role="alert">扩展信息格式错误，输入已保留；请填写合法 JSON 对象。</p>}
    </fieldset>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
