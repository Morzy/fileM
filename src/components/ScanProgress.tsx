import type { DirectoryScanProgress } from '../types/ipc';

// 展示总量未知的扫描进度，使用已发现数量与容量而非预估百分比。
export default function ScanProgress({ progress }: { progress: DirectoryScanProgress }) {
  // 将累计容量换算为便于阅读的单位，同时保留小文件的字节数。
  const bytes = progress.size;
  const size = bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(2) + ' GB'
    : bytes >= 1024 ** 2 ? (bytes / 1024 ** 2).toFixed(1) + ' MB'
    : bytes >= 1024 ? (bytes / 1024).toFixed(1) + ' KB' : bytes + ' B';
  // 文件数包含跳过索引的图片，因为容量统计覆盖原目录的所有文件。
  return <span role="status" aria-live="polite">已扫描 {progress.files.toLocaleString()} 个文件、{progress.directories.toLocaleString()} 个子文件夹 · {size}</span>;
}
