import { useState } from 'react';
import type { Category, Library } from '../types/ipc';

interface Props {
  library: Library;
  categories: Category[];
  busy: boolean;
  onSave: (categoryId: number, fileName: string) => Promise<void>;
  onClose: () => void;
}

// 收集历史文件名及分类，保存一条不关联实际文件的搜索记录。
export default function AddRecordDialog({ library, categories, busy, onSave, onClose }: Props) {
  // 默认归入其他分类，名称及保存错误仅在本次填写期间保留。
  const [fileName, setFileName] = useState('');
  const [categoryId, setCategoryId] = useState(
    categories.find(
      // 优先选择资料库预设的其他分类。
      (category) => {
        // 返回分类是否适合作为默认归属。
        return category.name === '其他';
      },
    )?.id ||
      categories[0]?.id ||
      0,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const disabled = busy || saving;

  // 校验填写内容并保存记录，失败时保留用户输入以便修正。
  async function save() {
    // 阻止空名称、无分类及重复提交。
    if (disabled || !fileName.trim() || !categoryId) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      // 等待本地持久化成功后再关闭表单。
      await onSave(categoryId, fileName.trim());
      onClose();
    } catch (error) {
      // 显示校验或写入错误，不丢失当前名称。
      setError((error as Error).message);
    } finally {
      // 无论保存结果如何，都解除表单提交状态。
      setSaving(false);
    }
  }

  // 返回独立记录表单，不提供选择或导入文件的入口。
  return (
    <div className="modal-backdrop">
      <section
        className="modal small"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-record-title"
      >
        <h2 id="add-record-title">添加记录</h2>
        <p>{library.name} · 记录曾经出现过的文件名，仅供搜索。</p>
        <label>
          文件名
          <input
            autoFocus
            value={fileName}
            disabled={disabled}
            placeholder="例如：曾经保存的资料.zip"
            onChange={
              // 同步输入的历史文件名。
              (event) => {
                // 保留原输入，提交时统一去除首尾空白。
                setFileName(event.target.value);
              }
            }
          />
        </label>
        <label>
          分类
          <select
            value={categoryId}
            disabled={disabled}
            onChange={
              // 同步记录在资料库中的逻辑分类。
              (event) => {
                // 将选择值转换为存储层使用的分类标识。
                setCategoryId(Number(event.target.value));
              }
            }
          >
            {categories.map(
              // 展示当前资料库可选的分类。
              (category) => {
                // 分类只用于搜索筛选，不创建文件位置。
                return (
                  <option
                    key={category.id}
                    value={category.id}
                  >
                    {category.name}
                  </option>
                );
              },
            )}
          </select>
        </label>
        <p className="hint">只保存到本地记录，不导入文件或文件夹，不提供打开、定位等文件操作。</p>
        {error && (
          <p
            className="warning"
            role="alert"
          >
            {error}
          </p>
        )}
        <div className="row end">
          <button
            disabled={disabled}
            onClick={onClose}
          >
            取消
          </button>
          <button
            className="primary"
            disabled={disabled || !fileName.trim() || !categoryId}
            onClick={save}
          >
            {saving ? '保存中…' : '保存记录'}
          </button>
        </div>
      </section>
    </div>
  );
}
