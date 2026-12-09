import path from 'node:path';
import { promises as fs, type Stats } from 'node:fs';
import type { DirectoryEntry, DirectoryScanProgress, Identity } from './storage-types';
// 从文件属性中提取扫描索引需要的身份、容量和时间。
const identity = (s: Identity): Identity => {
  // 返回独立属性对象，避免将文件句柄信息传给存储层。
  return {
    dev: s.dev,
    ino: s.ino,
    size: s.size,
    mtimeMs: s.mtimeMs
  };
};

// 读取普通文件或目录属性，拒绝符号链接和特殊文件。
async function inspect(p: string): Promise<Stats | undefined> {
  // 扫描只读取属性，不写入或移动源文件。
  try {
    const s = await fs.lstat(p);
    if (s.isSymbolicLink() || !s.isDirectory() && !s.isFile()) {throw new Error('文件夹内不支持符号链接、快捷目录或特殊文件：' + p);}
    // 类型有效后返回扫描属性，由调用方累计容量。
    return s;
  } catch (e) {
    // 文件不存在时由调用方决定是否中止扫描，其他错误保留原原因。
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;}
    throw e;
  }
}

// 解析文件夹内部路径，防止路径越界或父目录被符号链接重定向。
async function safePath(root: string, relativePath: string): Promise<string> {
  // 相对路径必须指向根目录内部，禁止解析到外部位置。
  const p = path.resolve(root, ...relativePath.split('/'));
  const relative = path.relative(root, p);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {throw new Error('内部路径越出文件夹');}
  if (path.relative(path.dirname(p), await fs.realpath(path.dirname(p))) !== '') {throw new Error('文件夹内部目录已被重定向');}
  // 返回经过边界与重定向检查的实际扫描路径。
  return p;
}

// 遍历普通目录并收集文件属性，边扫描边报告数量和容量，不读取文件内容。
export async function scanDirectoryAsset(root: string,
  // 未指定取消检查时允许扫描继续进行。
  check = () => {
    // 默认扫描不绑定任务取消状态。
  }, onProgress?: (progress: DirectoryScanProgress) => void): Promise<DirectoryEntry[]> {
  // 验证根目录及实际路径，拒绝符号链接重定向。
  const rootStat = await inspect(root);
  if (!rootStat?.isDirectory() || path.relative(root, await fs.realpath(root)) !== '') {throw new Error('文件夹不存在或已被重定向');}
  const result: DirectoryEntry[] = [],
    pending = [''];
  // 总文件数尚未知，先从零开始累计扫描统计。
  const progress: DirectoryScanProgress = { files: 0, directories: 0, size: 0 };
  onProgress?.({ ...progress });
  // 使用目录队列逐层扫描，在每个目录和文件节点响应取消。
  while (pending.length) {
    check();
    const relative = pending.pop()!;
    const folder = relative ? await safePath(root, relative) : root;
    const entries = await fs.readdir(folder, {
      withFileTypes: true
    });
    for (const item of entries.sort(
      // 以名称排序目录项，保持多次扫描的遍历顺序一致。
      (a, b) => {
        // 同一目录中按文件名决定扫描顺序。
        return a.name.localeCompare(b.name);
      })) {
      check();
      const child = relative ? relative + '/' + item.name : item.name;
      const s = await inspect(await safePath(root, child));
      if (!s) {throw new Error('扫描期间文件已被移除：' + child);}
      result.push({
        relativePath: child,
        kind: s.isDirectory() ? 'directory' : 'file',
        sourceIdentity: identity(s)
      });
      // 子目录加入待扫描队列，普通文件累加数量和实际容量。
      if (s.isDirectory()) {
        progress.directories++;
        pending.push(child);
      } else {
        progress.files++;
        progress.size += s.size;
      }
      onProgress?.({ ...progress });
    }
  }
  // 返回完整清单，调用方在扫描成功后原子替换索引。
  return result;
}
