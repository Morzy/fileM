import path from 'node:path';
import { promises as fs, type Stats } from 'node:fs';
import * as dataStore from './storage';
import type { DirectoryEntry, DirectoryScanProgress, FileTask, Identity } from './storage-types';
const identity = (s: Identity): Identity => ({
  dev: s.dev,
  ino: s.ino,
  size: s.size,
  mtimeMs: s.mtimeMs
});
const sameFile = (a: Identity, b: Identity): boolean => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: Identity, b: Identity): boolean => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;

async function inspect(p: string): Promise<Stats | undefined> {
  try {
    const s = await fs.lstat(p);
    if (s.isSymbolicLink() || !s.isDirectory() && !s.isFile()) throw new Error('文件夹内不支持符号链接、快捷目录或特殊文件：' + p);
    return s;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function safePath(root: string, relativePath: string): Promise<string> {
  const p = path.resolve(root, ...relativePath.split('/'));
  const relative = path.relative(root, p);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('内部路径越出文件夹');
  if (path.relative(path.dirname(p), await fs.realpath(path.dirname(p))) !== '') throw new Error('文件夹内部目录已被重定向');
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
  if (!rootStat?.isDirectory() || path.relative(root, await fs.realpath(root)) !== '') throw new Error('文件夹不存在或已被重定向');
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
      if (!s) throw new Error('扫描期间文件已被移除：' + child);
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
export class DirectoryTransfer {
  constructor(private save: (task: FileTask, stage?: FileTask['stage']) => Promise<void>, private check: () => void, private digest: (p: string) => Promise<string>, private sync: (p: string) => Promise<void>) {}

  private async saveEntry(task: FileTask, entry: DirectoryEntry): Promise<void> {
    await dataStore.request({
      operation: 'taskEntrySave',
      taskId: task.id,
      entry
    });
  }

  async verifySource(task: FileTask): Promise<void> {
    const root = await inspect(task.source);
    if (!root?.isDirectory() || !unchanged(root, task.sourceIdentity)) throw new Error('源文件夹已变更，请重新准备导入');
    const current = await scanDirectoryAsset(task.source, this.check),
      expected = new Map(task.entries!.map(e => [e.relativePath, e]));
    if (current.length !== expected.size) throw new Error('源文件夹内容发生变化，请重新准备导入');
    for (const e of current) {
      const before = expected.get(e.relativePath);
      if (!before || before.kind !== e.kind || !unchanged(before.sourceIdentity, e.sourceIdentity)) throw new Error('源文件夹内资料已变更：' + e.relativePath);
    }
  }

  // 按持久化清单创建完整目标目录，Windows 使用可写句柄同步文件后校验内容。
  async create(task: FileTask): Promise<void> {
    // 创建目标前核验源目录，禁止合并已有文件夹。
    await this.verifySource(task);
    await fs.mkdir(task.target); // Exclusive: an existing folder is never merged or overwritten.
    task.targetIdentity = identity((await inspect(task.target))!);
    await this.save(task, 'target-created');
    // 初始化进度和清单状态，保证恢复时只处理本任务拥有的目标。
    const entries = task.entries!;
    task.progress = {
      completed: 0,
      total: entries.filter(e => e.kind === 'file').length
    };
    for (const e of entries) {
      this.check();
      if (e.targetIdentity || e.digest) {
        e.targetIdentity = undefined;
        e.digest = undefined;
        await this.saveEntry(task, e);
      }
    }
    // 先创建父目录，再按清单转移普通文件。
    const directories = entries.filter(e => e.kind === 'directory').sort((a, b) => a.relativePath.split('/').length - b.relativePath.split('/').length);
    for (const e of directories) {
      this.check();
      const target = await safePath(task.target, e.relativePath);
      await fs.mkdir(target);
      e.targetIdentity = identity((await inspect(target))!);
      await this.saveEntry(task, e);
    }
    for (const e of entries.filter(e => e.kind === 'file')) {
      // 每个文件转移前检查取消状态及源文件身份。
      this.check();
      const source = await safePath(task.source, e.relativePath),
        target = await safePath(task.target, e.relativePath);
      const before = await inspect(source);
      if (!before?.isFile() || !unchanged(before, e.sourceIdentity)) throw new Error('源文件已变更：' + e.relativePath);
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        // 优先使用硬链接；跨盘或不支持硬链接时以独占创建方式复制。
        try {
          await fs.link(source, target);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(code || '')) throw error;
          handle = await fs.open(target, 'wx');
        }
        // 保存目标归属，避免中断恢复时误删外部文件。
        e.targetIdentity = identity(handle ? await handle.stat() : (await inspect(target))!);
        await this.saveEntry(task, e);
        if (handle) {
          // 分块复制并同步目标数据，任何读取或写入异常都保留源文件。
          const reader = await fs.open(source, 'r');
          try {
            const buffer = Buffer.alloc(1024 * 1024);
            let position = 0;
            while (true) {
              this.check();
              const {
                bytesRead
              } = await reader.read(buffer, 0, buffer.length, position);
              if (!bytesRead) break;
              let written = 0;
              while (written < bytesRead) written += (await handle.write(buffer, written, bytesRead - written, position + written)).bytesWritten;
              position += bytesRead;
            }
            await handle.sync();
          } finally {
            // 无论复制是否成功，都释放源文件句柄。
            await reader.close();
          }
          await handle.close();
          handle = undefined;
        } else {
          // Windows 同步需要写权限且 r+ 不截断内容；其他平台保留只读同步权限。
          const file = await fs.open(target, process.platform === 'win32' ? 'r+' : 'r');
          try {
            await file.sync();
          } finally {
            // 避免同步失败时留下影响文件清理的打开句柄。
            await file.close();
          }
        }
        // 核验文件内容及源身份，记录成功转移的文件进度。
        e.digest = await this.digest(source);
        if (e.digest !== (await this.digest(target))) throw new Error('内部文件内容校验失败：' + e.relativePath);
        const after = await inspect(source);
        if (!after || !unchanged(after, e.sourceIdentity)) throw new Error('复制期间源文件已变更：' + e.relativePath);
        e.targetIdentity = identity((await inspect(target))!);
        await this.saveEntry(task, e);
        task.progress.completed++;
        if (task.progress.completed % 10 === 0 || task.progress.completed === task.progress.total) await this.save(task, 'target-created');
      } finally {
        // 释放复制模式中可能尚未关闭的目标句柄。
        await handle?.close();
      }
    }
    // 从子目录到父目录同步目录变更，最终核验两端结构再标记就绪。
    for (const e of directories.reverse()) await this.sync(await safePath(task.target, e.relativePath));
    await this.sync(task.target);
    await this.sync(path.dirname(task.target));
    await this.verifySource(task);
    await this.verify(task, true);
    await this.save(task, 'ready');
  }

  async verify(task: FileTask, exact = false): Promise<void> {
    const root = await inspect(task.target);
    if (!root?.isDirectory() || !task.targetIdentity || !sameFile(root, task.targetIdentity)) throw new Error('目标文件夹缺失或已被替换');
    if (!task.entries) throw new Error('缺少文件夹操作清单，保留所有文件');
    for (const e of task.entries) {
      this.check();
      const s = await inspect(await safePath(task.target, e.relativePath));
      if (!s || !e.targetIdentity || !sameFile(s, e.targetIdentity) || s.isDirectory() !== (e.kind === 'directory')) throw new Error('目标内容缺失或已被替换：' + e.relativePath);
      if (e.kind === 'file' && (!e.digest || (await this.digest(await safePath(task.target, e.relativePath))) !== e.digest)) throw new Error('目标内容已变更：' + e.relativePath);
    }
    if (exact) {
      const current = await scanDirectoryAsset(task.target, this.check);
      if (current.length !== task.entries.length) throw new Error('目标文件夹出现未登记内容，保留源文件等待检查');
    }
  }

  async removeTarget(task: FileTask): Promise<void> {
    const root = await inspect(task.target);
    if (!root) return;
    if (!root.isDirectory() || !task.targetIdentity || !sameFile(root, task.targetIdentity) || !task.entries) throw new Error('目标归属无法确认，保留文件夹等待检查');
    const actual = await scanDirectoryAsset(task.target),
      expected = new Map(task.entries.map(e => [e.relativePath, e]));
    // Check ownership for every existing entry before deleting anything.
    for (const item of actual) {
      const e = expected.get(item.relativePath);
      if (!e?.targetIdentity || !sameFile(e.targetIdentity, item.sourceIdentity)) throw new Error('存在无法确认归属的目标内容：' + item.relativePath);
    }
    for (const e of [...task.entries].sort((a, b) => b.relativePath.split('/').length - a.relativePath.split('/').length)) {
      let target: string;
      try {
        target = await safePath(task.target, e.relativePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const s = await inspect(target);
      if (!s) continue;
      if (!e.targetIdentity || !sameFile(s, e.targetIdentity)) throw new Error('目标内容已被替换，保留文件');
      if (e.kind === 'directory') await fs.rmdir(target);else await fs.unlink(target);
    }
    await fs.rmdir(task.target);
    await this.sync(path.dirname(task.target));
  }

  async cleanupSource(task: FileTask): Promise<void> {
    await this.verify(task);
    const root = await inspect(task.source);
    if (!root) return;
    if (!root.isDirectory() || !sameFile(root, task.sourceIdentity)) throw new Error('源文件夹已被替换，保留等待检查');
    for (const e of task.entries!.filter(e => e.kind === 'file')) {
      this.check();
      let source: string;
      try {
        source = await safePath(task.source, e.relativePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const current = await inspect(source);
      if (!current) continue; // An earlier cleanup attempt may already have removed this file.
      if (!current.isFile() || !unchanged(current, e.sourceIdentity) || (await this.digest(source)) !== e.digest) throw new Error('源文件已变更，保留等待检查：' + e.relativePath);
      const last = await inspect(source);
      if (!last || !unchanged(last, e.sourceIdentity)) throw new Error('源文件已变更：' + e.relativePath);
      await fs.unlink(source);
      await this.sync(path.dirname(source));
    }
    for (const e of task.entries!.filter(e => e.kind === 'directory').sort((a, b) => b.relativePath.split('/').length - a.relativePath.split('/').length)) {
      let source: string;
      try {
        source = await safePath(task.source, e.relativePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const current = await inspect(source);
      if (!current) continue;
      if (!current.isDirectory() || !sameFile(current, e.sourceIdentity)) throw new Error('源子目录已被替换，保留等待检查');
      await fs.rmdir(source);
    }
    // Never recursively delete: new or changed source entries keep the folder in pending-cleanup.
    const last = await inspect(task.source);
    if (!last || !sameFile(last, task.sourceIdentity)) throw new Error('源文件夹已被替换');
    await fs.rmdir(task.source);
    await this.sync(path.dirname(task.source));
  }
}
