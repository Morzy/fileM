import path from 'node:path';
import { promises as fs, constants, createReadStream } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import * as dataStore from './storage';
import { filename, metadata, positiveId, object } from './validation';
import { type Asset, type AssetInput, type Category, type FileTask, type Identity, type Library, type Metadata, type PreparedImport, type AppSnapshot, type IndexedFile, type ImportOptions } from './storage-types';
import { DirectoryTransfer, scanDirectoryAsset } from './directory-transfer';
const ignored = new Set(['.DS_Store', 'desktop.ini', 'Thumbs.db']);
const terminal = new Set(['done', 'failed', 'cancelled']);

function identity(s: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}): Identity {
  return {
    dev: s.dev,
    ino: s.ino,
    size: s.size,
    mtimeMs: s.mtimeMs
  };
}

function sameFile(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a: Identity, b: Identity): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function within(root: string, target: string): boolean {
  const r = path.relative(root, target);
  return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
}

async function stat(p: string): Promise<Identity | undefined> {
  try {
    const s = await fs.lstat(p);
    if (!s.isFile() && !s.isDirectory() || s.isSymbolicLink()) throw new Error('只支持普通文件或文件夹，不能操作符号链接或特殊文件');
    return identity(s);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (e) {
    // Windows does not expose directory fsync through Node; do not hide I/O failures.
    const code = (e as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(code || '')) throw e;
  } finally {
    await handle?.close();
  }
}

export class LibraryService {
  currentLibraryId: number | null = null;
  busy = false;
  private activeId: string | null = null;
  private cancelled = false;
  private running: Promise<unknown> | null = null;
  private directoryTransfer = new DirectoryTransfer((task, stage) => this.save(task, stage), () => this.checkCancelled(), p => this.digest(p), syncDirectory);

  constructor(private trash: (p: string) => Promise<void>, private notify: (task: FileTask) => void = () => {}) {}

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('文件操作正在进行，请等待完成');
    this.busy = true;
    const running = work();
    this.running = running;
    try {
      return await running;
    } finally {
      this.busy = false;
      this.running = null;
      this.activeId = null;
      this.cancelled = false;
    }
  }

  async waitForIdle(): Promise<void> {
    await this.running?.catch(() => {});
  }

  cancel(id: string): void {
    if (id === this.activeId) this.cancelled = true;
  }

  private checkCancelled(): void {
    if (this.cancelled) throw new Error('操作已取消，源文件保留');
  }

  async libraries(): Promise<Library[]> {
    const libs = await dataStore.request<Library[]>({
      operation: 'libraries'
    });
    return Promise.all(libs.map(async l => {
      try {
        const s = await fs.stat(l.root);
        if (!s.isDirectory()) throw new Error('资料库根目录不是目录');
        await fs.access(l.root, constants.W_OK | constants.R_OK);
        return {
          ...l,
          available: true
        };
      } catch (e) {
        return {
          ...l,
          available: false,
          error: (e as Error).message
        };
      }
    }));
  }

  async snapshot(): Promise<AppSnapshot> {
    const storage = await dataStore.getStorageInfo();
    if (!storage.ready) return {
      libraries: [],
      categories: [],
      currentLibraryId: this.currentLibraryId,
      storage,
      tasks: [],
      busy: this.busy
    };
    const [libraries, categories, tasks] = await Promise.all([this.libraries(), dataStore.request<Category[]>({
      operation: 'categories'
    }), dataStore.request<FileTask[]>({
      operation: 'tasks'
    })]);
    return {
      libraries,
      categories,
      tasks,
      currentLibraryId: this.currentLibraryId,
      storage,
      busy: this.busy
    };
  }

  async switchLibrary(id: number): Promise<void> {
    if (this.busy) throw new Error('文件操作进行时不能切换资料库');
    positiveId(id);
    if (!(await this.libraries()).some(l => l.id === id)) throw new Error('资料库未登记');
    if (this.busy) throw new Error('文件操作进行时不能切换资料库');
    this.currentLibraryId = id;
  }

  async createLibrary(root: string, name: string): Promise<Library> {
    return this.exclusive(async () => {
      if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('请选择绝对路径的资料库目录');
      root = await fs.realpath(root);
      const libs = await this.libraries();
      const existing = libs.find(l => path.relative(l.root, root) === '');
      if (existing) {
        this.currentLibraryId = existing.id;
        return existing;
      }
      if (libs.some(l => within(l.root, root) || within(root, l.root))) throw new Error('资料库根目录不能相互嵌套');
      if (!(await fs.stat(root)).isDirectory()) throw new Error('资料库必须是目录');
      await fs.access(root, constants.W_OK | constants.R_OK);
      const entries = await fs.readdir(root);
      if (entries.some(n => !ignored.has(n))) throw new Error('新资料库必须选择空目录（系统隐藏文件除外）');
      const created: string[] = [];
      try {
        for (const label of ['视频', '漫画', '游戏', '文档', '其他']) {
          const p = path.join(root, label);
          await fs.mkdir(p);
          created.push(p);
        }
        const lib = await dataStore.request<Library>({
          operation: 'createLibrary',
          root,
          name: name.trim() || path.basename(root)
        });
        this.currentLibraryId = lib.id;
        return lib;
      } catch (e) {
        for (const p of created) await fs.rmdir(p).catch(() => {});
        throw e;
      }
    });
  }

  async addCategory(libraryId: number, label: string): Promise<Category> {
    return this.exclusive(async () => {
      const l = await this.library(libraryId);
      label = filename(label);
      const categories = await dataStore.request<Category[]>({
        operation: 'categories',
        libraryId
      });
      if (categories.some(c => c.name.toLowerCase() === label.toLowerCase())) throw new Error('分类已存在');
      const p = path.join(l.root, label);
      await fs.mkdir(p);
      try {
        return await dataStore.request({
          operation: 'addCategory',
          libraryId,
          name: label
        });
      } catch (e) {
        await fs.rmdir(p).catch(() => {});
        throw e;
      }
    });
  }

  private async library(id: number): Promise<Library> {
    positiveId(id);
    const l = (await this.libraries()).find(l => l.id === id);
    if (!l) throw new Error('资料库未登记');
    if (!l.available) throw new Error('资料库不可用：' + l.error);
    // Do not allow a replaced root symlink to redirect any operation.
    if (path.relative(l.root, await fs.realpath(l.root)) !== '') throw new Error('资料库根目录已被重定向，请检查目录');
    return l;
  }

  private async checkedPath(libraryId: number, relativePath: string): Promise<string> {
    const l = await this.library(libraryId);
    if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) throw new Error('无效的资产路径');
    const parts = relativePath.split('/');
    if (parts.length !== 2) throw new Error('资产必须位于根目录／分类／文件');
    parts.forEach(filename);
    const target = path.resolve(l.root, ...parts);
    if (!within(l.root, target)) throw new Error('文件不在所属资料库内');
    const parent = await fs.realpath(path.dirname(target));
    if (path.relative(path.dirname(target), parent) !== '') throw new Error('分类目录已被重定向');
    return target;
  }

  async asset(id: number): Promise<Asset> {
    const a = await dataStore.request<Asset | undefined>({
      operation: 'asset',
      id: positiveId(id)
    });
    if (!a) throw new Error('文件记录不存在');
    return a;
  }

  async pathForAsset(id: number): Promise<string> {
    const a = await this.asset(id);
    if (a.state === 'deleted') throw new Error('文件已移入回收站');
    const p = await this.checkedPath(a.libraryId, a.relativePath);
    const s = await stat(p);
    if (s && (await fs.lstat(p)).isDirectory() !== (a.kind === 'directory')) throw new Error('资料项类型与实际路径不一致，请检查文件或文件夹');
    if (!s) {
      await dataStore.request({
        operation: 'state',
        id: a.id,
        state: 'missing'
      });
      throw new Error('文件不存在，可能已被外部移动或删除');
    }
    if (a.state === 'missing') await dataStore.request({
      operation: 'state',
      id: a.id,
      state: 'active'
    });
    return p;
  }

  async pathForIndexedFile(id: number): Promise<string> {
    const file = await dataStore.request<IndexedFile | undefined>({
      operation: 'indexedFile',
      id: positiveId(id)
    });
    if (!file) throw new Error('内部文件索引已更新，请重新搜索');
    const a = await this.asset(file.assetId);
    if (a.kind !== 'directory') throw new Error('内部文件不属于文件夹资料');
    const root = await this.pathForAsset(a.id),
      parts = file.relativePath.split('/');
    if (path.isAbsolute(file.relativePath) || parts.some(p => !p || p === '.' || p === '..' || p.includes('\0'))) throw new Error('无效的内部文件路径');
    const target = path.resolve(root, ...parts);
    if (!within(root, target) || path.relative(path.dirname(target), await fs.realpath(path.dirname(target))) !== '') throw new Error('内部文件路径已被重定向');
    const s = await fs.lstat(target).catch(e => {
      if (e.code === 'ENOENT') throw new Error('内部文件已移动或删除，请更新文件夹索引');
      throw e;
    });
    if (!s.isFile() || s.isSymbolicLink()) throw new Error('内部路径不是普通文件，请更新索引');
    return target;
  }

  async refreshFolderIndex(id: number): Promise<Asset> {
    return this.exclusive(async () => {
      const a = await this.asset(id);
      if (a.kind !== 'directory') throw new Error('只能更新文件夹的内部文件索引');
      const root = await this.pathForAsset(a.id),
        entries = await scanDirectoryAsset(root);
      return dataStore.request({
        operation: 'indexDirectory',
        assetId: a.id,
        entries,
        modifiedAt: new Date((await fs.stat(root)).mtimeMs).toISOString()
      });
    });
  }

  async prepare(libraryId: number, sources: string[]): Promise<PreparedImport[]> {
    await this.library(libraryId);
    if (!Array.isArray(sources) || sources.length > 1000) throw new Error('一次最多选择 1000 个文件或文件夹');
    const categories = await dataStore.request<Category[]>({
      operation: 'categories',
      libraryId
    });
    const libs = await dataStore.request<Library[]>({
      operation: 'libraries'
    });
    const result: PreparedImport[] = [];
    for (const source of [...new Set(sources)]) {
      if (typeof source !== 'string' || !path.isAbsolute(source)) throw new Error('文件路径无效');
      const s = await stat(source);
      if (!s) throw new Error('文件不存在：' + source);
      const canonical = await fs.realpath(source);
      const kind = (await fs.lstat(source)).isDirectory() ? 'directory' : 'file';
      if (kind === 'directory' && libs.some(l => path.relative(canonical, l.root) === '' || within(canonical, l.root))) throw new Error('不能导入资料库根目录或包含资料库的上级目录');
      let existing: Asset | undefined;
      for (const l of libs) {
        if (within(l.root, canonical)) existing = await dataStore.request({
          operation: 'assetContainingPath',
          libraryId: l.id,
          relativePath: path.relative(l.root, canonical).split(path.sep).join('/')
        });
        if (existing) break;
        if (kind === 'directory' && within(l.root, canonical) && (await dataStore.request<number>({
          operation: 'assetsUnderPath',
          libraryId: l.id,
          relativePath: path.relative(l.root, canonical).split(path.sep).join('/')
        }))) throw new Error('文件夹包含已单独纳管的资料项，不能整体导入');
      }
      const fileName = filename(path.basename(source));
      const ext = path.extname(fileName).toLowerCase();
      const category = kind === 'directory' ? '其他' : ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.wmv', '.m4v', '.flv', '.ts'].includes(ext) ? '视频' : ['.pdf', '.txt', '.md', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.epub'].includes(ext) ? '文档' : '其他';
      const entries = kind === 'directory' && !existing ? await scanDirectoryAsset(canonical, () => this.checkCancelled()) : undefined;
      result.push({
        kind,
        source: canonical,
        fileName,
        size: existing?.size ?? (entries ? entries.filter(e => e.kind === 'file').reduce((sum, e) => sum + e.sourceIdentity.size, 0) : s.size),
        categoryId: categories.find(c => c.name === category)!.id,
        existing
      });
    }
    return result.filter(item => !result.some(parent => parent !== item && parent.kind === 'directory' && within(parent.source, item.source)));
  }

  async edit(id: number, value: Metadata): Promise<Asset> {
    if (this.busy) throw new Error('请等待文件操作完成后修改信息');
    return dataStore.request({
      operation: 'edit',
      id: positiveId(id),
      metadata: metadata(value)
    });
  }

  private async save(task: FileTask, stage?: FileTask['stage'], error?: string): Promise<void> {
    if (stage) task.stage = stage;
    task.error = error;
    await dataStore.request({
      operation: 'taskSave',
      task: {
        ...task,
        entries: undefined
      }
    });
    this.notify({
      ...task,
      entries: undefined
    });
  }

  private async digest(p: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(p)) {
      this.checkCancelled();
      hash.update(chunk);
    }
    return hash.digest('hex');
  }

  async importFile(libraryId: number, source: string, categoryId: number, value: Metadata, taskId = randomUUID(), options: ImportOptions = {}): Promise<Asset> {
    if (!object(options) || options.skipImageIndex !== undefined && typeof options.skipImageIndex !== 'boolean') throw new Error('图片索引选项必须是布尔值');
    return this.exclusive(async () => {
      this.activeId = taskId;
      const p = (await this.prepare(libraryId, [source]))[0];
      if (p.existing) return p.existing;
      if (p.kind !== 'directory' && options.skipImageIndex) throw new Error('跳过图片索引仅适用于文件夹导入');
      return this.transfer('import', libraryId, p.source, categoryId, p.fileName, metadata(value), undefined, taskId, options);
    });
  }

  async relocate(id: number, categoryId: number, newName: string, taskId = randomUUID()): Promise<Asset> {
    return this.exclusive(async () => {
      const a = await this.asset(id);
      const source = await this.pathForAsset(id);
      newName = filename(newName);
      if (categoryId === a.categoryId && newName === a.fileName) return a;
      return this.transfer(categoryId === a.categoryId ? 'rename' : 'move', a.libraryId, source, categoryId, newName, metadata(a), a, taskId);
    });
  }

  private async transfer(kind: FileTask['kind'], libraryId: number, source: string, categoryId: number, name: string, m: Metadata, previous?: Asset, taskId = randomUUID(), options: ImportOptions = {}): Promise<Asset> {
    if (!/^[a-f0-9-]{36}$/i.test(taskId)) throw new Error('无效的任务 ID');
    if ((await dataStore.request<FileTask[]>({
      operation: 'tasks'
    })).some(t => t.id === taskId)) throw new Error('任务 ID 已存在');
    this.activeId = taskId;
    const categories = await dataStore.request<Category[]>({
      operation: 'categories',
      libraryId
    });
    const c = categories.find(c => c.id === positiveId(categoryId));
    if (!c) throw new Error('分类不属于此资料库，请选择或新增分类');
    const sourceIdentity = await stat(source);
    if (!sourceIdentity) throw new Error('源文件不存在');
    const target = await this.checkedPath(libraryId, c.name + '/' + name);
    const assetKind = (await fs.lstat(source)).isDirectory() ? 'directory' : 'file';
    const entries = assetKind === 'directory' ? await scanDirectoryAsset(source, () => this.checkCancelled()) : undefined;
    const asset: AssetInput = {
      ...m,
      kind: assetKind,
      skipImageIndex: assetKind === 'directory' ? previous?.skipImageIndex ?? options.skipImageIndex ?? false : undefined,
      libraryId,
      categoryId,
      relativePath: c.name + '/' + name,
      fileName: name,
      originalName: previous?.originalName || name,
      sourcePath: previous?.sourcePath || source,
      size: entries ? entries.filter(e => e.kind === 'file').reduce((sum, e) => sum + e.sourceIdentity.size, 0) : sourceIdentity.size,
      importedAt: previous?.importedAt || new Date().toISOString(),
      modifiedAt: new Date(sourceIdentity.mtimeMs).toISOString(),
      state: 'active'
    };
    const task: FileTask = {
      id: taskId,
      entries,
      kind,
      libraryId,
      assetId: previous?.id,
      source,
      target,
      sourceIdentity,
      stage: 'planned',
      asset,
      createdAt: new Date().toISOString()
    };
    await dataStore.request({
      operation: 'taskBegin',
      task
    });
    this.notify({
      ...task,
      entries: undefined
    });
    try {
      await this.createTarget(task);
      return await this.finish(task);
    } catch (error) {
      return this.failed(task, error as Error);
    }
  }

  private async createDirectoryTarget(task: FileTask): Promise<void> {
    const original = task.asset.fileName,
      category = task.asset.relativePath.split('/')[0];
    for (let suffix = 0; suffix < 100000; suffix++) {
      this.checkCancelled();
      const name = suffix ? filename(original + ' (' + suffix + ')') : original;
      task.asset.fileName = name;
      task.asset.relativePath = category + '/' + name;
      task.target = await this.checkedPath(task.libraryId, task.asset.relativePath);
      if (task.target === task.source || (await dataStore.request({
        operation: 'assetByPath',
        libraryId: task.libraryId,
        relativePath: task.asset.relativePath
      }))) continue;
      await this.save(task, 'planned');
      try {
        await this.directoryTransfer.create(task);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST' && !task.targetIdentity) continue;
        throw e;
      }
    }
    throw new Error('同名文件夹过多，无法分配目标名称');
  }

  private async createTarget(task: FileTask): Promise<void> {
    if (task.asset.kind === 'directory') return this.createDirectoryTarget(task);
    const original = task.asset.fileName;
    const ext = path.extname(original),
      stem = original.slice(0, original.length - ext.length);
    const category = task.asset.relativePath.split('/')[0];
    const source = await stat(task.source);
    if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('源文件已变更，请重新导入');
    for (let suffix = 0; suffix < 100000; suffix++) {
      this.checkCancelled();
      const name = suffix ? filename(stem + ' (' + suffix + ')' + ext) : original;
      task.asset.fileName = name;
      task.asset.relativePath = category + '/' + name;
      task.target = await this.checkedPath(task.libraryId, task.asset.relativePath);
      if (task.target === task.source || (await dataStore.request({
        operation: 'assetByPath',
        libraryId: task.libraryId,
        relativePath: task.asset.relativePath
      }))) continue;
      await this.save(task, 'planned');
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        try {
          await fs.link(task.source, task.target);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') continue;
          if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(code || '')) throw e;
          handle = await fs.open(task.target, 'wx');
        }
        task.targetIdentity = identity(handle ? await handle.stat() : await fs.lstat(task.target));
        await this.save(task, 'target-created');
        if (handle) {
          const reader = await fs.open(task.source, 'r');
          try {
            const buffer = Buffer.alloc(1024 * 1024);
            let position = 0;
            while (true) {
              this.checkCancelled();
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
            await reader.close();
          }
          await handle.close();
          handle = undefined;
        } else {
          const sync = await fs.open(task.target, 'r');
          try {
            await sync.sync();
          } finally {
            await sync.close();
          }
        }
        this.checkCancelled();
        task.digest = await this.digest(task.source);
        if (task.digest !== (await this.digest(task.target))) throw new Error('文件内容校验失败，源文件保留');
        const after = await stat(task.source);
        if (!after || !unchanged(after, task.sourceIdentity)) throw new Error('复制期间源文件发生变化');
        task.targetIdentity = (await stat(task.target))!;
        await syncDirectory(path.dirname(task.target));
        await this.save(task, 'ready');
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST' && !task.targetIdentity) continue;
        throw e;
      } finally {
        await handle?.close();
      }
    }
    throw new Error('同名文件过多，无法分配目标名称');
  }

  private async verifyTarget(task: FileTask): Promise<void> {
    const target = await this.checkedPath(task.libraryId, task.asset.relativePath);
    if (target !== task.target) throw new Error('任务目标路径不一致');
    if (task.asset.kind === 'directory') {
      await this.directoryTransfer.verify(task);
      return;
    }
    const s = await stat(target);
    if (!s || !task.targetIdentity || !sameFile(s, task.targetIdentity) || !task.digest || (await this.digest(target)) !== task.digest) throw new Error('目标文件缺失或已变更，需人工检查');
  }

  private async finish(task: FileTask): Promise<Asset> {
    this.checkCancelled();
    await this.verifyTarget(task);
    if (task.asset.kind === 'directory') {
      await this.directoryTransfer.verifySource(task);
      await this.directoryTransfer.verify(task, true);
    }
    const a = await dataStore.request<Asset>({
      operation: 'commit',
      task
    });
    task.assetId = a.id;
    task.stage = 'committed';
    this.notify({
      ...task,
      entries: undefined
    });
    // Cancellation after commit keeps both files until a later explicit retry.
    if (this.cancelled) {
      await this.save(task, 'pending-cleanup', '已归档，源文件待清理');
      await dataStore.request({
        operation: 'state',
        id: a.id,
        state: 'pending-cleanup'
      });
      return {
        ...a,
        state: 'pending-cleanup'
      };
    }
    await this.cleanupSource(task);
    return this.asset(a.id);
  }

  private async cleanupSource(task: FileTask): Promise<void> {
    try {
      await this.verifyTarget(task);
      if (task.asset.kind === 'directory') await this.directoryTransfer.cleanupSource(task);
      const source = task.asset.kind === 'directory' ? undefined : await stat(task.source);
      if (source) {
        if (!unchanged(source, task.sourceIdentity) || (await this.digest(task.source)) !== task.digest) throw new Error('源文件已变更，保留源文件等待人工检查');
        // Recheck both identities immediately before unlinking.
        const last = await stat(task.source);
        if (!last || !unchanged(last, task.sourceIdentity)) throw new Error('源文件已变更');
        await fs.unlink(task.source);
        await syncDirectory(path.dirname(task.source));
      }
      await dataStore.request({
        operation: 'state',
        id: task.assetId!,
        state: 'active'
      });
      await this.save(task, 'done');
    } catch (e) {
      await dataStore.request({
        operation: 'state',
        id: task.assetId!,
        state: 'pending-cleanup'
      });
      await this.save(task, 'pending-cleanup', (e as Error).message);
    }
  }

  private async failed(task: FileTask, error: Error): Promise<never> {
    // A lost database reply may still represent a committed transaction.
    let persisted: FileTask | undefined;
    try {
      persisted = (await dataStore.request<FileTask[]>({
        operation: 'tasks'
      })).find(t => t.id === task.id);
    } catch {
      throw new Error(error.message + '；任务记录暂不可读，保留全部文件，重启后恢复');
    }
    if (persisted && ['committed', 'pending-cleanup'].includes(persisted.stage)) {
      await this.save(persisted, 'pending-cleanup', error.message);
      if (persisted.assetId) await dataStore.request({
        operation: 'state',
        id: persisted.assetId,
        state: 'pending-cleanup'
      });
      throw error;
    }
    try {
      await this.checkedPath(task.libraryId, task.asset.relativePath);
      if (task.asset.kind === 'directory') await this.directoryTransfer.removeTarget(task);
      const target = task.asset.kind === 'directory' ? undefined : await stat(task.target);
      if (target) {
        if (!task.targetIdentity || !sameFile(target, task.targetIdentity)) throw new Error('目标归属无法确认，保留文件等待人工检查');
        await fs.unlink(task.target);
      }
      await this.save(task, this.cancelled ? 'cancelled' : 'failed', error.message);
    } catch (cleanup) {
      await this.save(task, 'needs-review', error.message + '；' + (cleanup as Error).message);
    }
    throw error;
  }

  async delete(id: number): Promise<void> {
    return this.exclusive(async () => {
      const a = await this.asset(id),
        source = await this.pathForAsset(id);
      const task: FileTask = {
        id: randomUUID(),
        kind: 'delete',
        libraryId: a.libraryId,
        assetId: id,
        source,
        target: source,
        sourceIdentity: (await stat(source))!,
        asset: {
          ...a,
          state: 'deleted'
        },
        stage: 'planned',
        createdAt: new Date().toISOString()
      };
      await this.save(task);
      try {
        await this.trash(source);
        await dataStore.request({
          operation: 'commit',
          task
        });
        await this.save(task, 'done');
      } catch (e) {
        const stillThere = await stat(source);
        await this.save(task, stillThere ? 'failed' : 'needs-review', (e as Error).message);
        throw e;
      }
    });
  }

  async recover(onlyId?: string): Promise<void> {
    return this.exclusive(async () => {
      const tasks = await dataStore.request<FileTask[]>({
        operation: 'tasks'
      });
      for (const summary of tasks) {
        if (onlyId && summary.id !== onlyId || terminal.has(summary.stage)) continue;
        const task = await dataStore.request<FileTask>({
          operation: 'taskDetail',
          id: summary.id
        });
        if (onlyId && task.id !== onlyId || terminal.has(task.stage)) continue;
        this.activeId = task.id;
        this.cancelled = false;
        try {
          await this.library(task.libraryId);
          if (task.kind === 'delete') {
            const current = await stat(await this.checkedPath(task.libraryId, task.asset.relativePath));
            if (!current) {
              await dataStore.request({
                operation: 'commit',
                task
              });
              await this.save(task, 'done');
            } else await this.save(task, 'needs-review', '删除任务中断，文件仍存在；请检查后重新删除');
            continue;
          }
          if ((await this.checkedPath(task.libraryId, task.asset.relativePath)) !== task.target) throw new Error('任务目标路径不一致，需人工检查');
          if (['committed', 'pending-cleanup'].includes(task.stage)) {
            await this.cleanupSource(task);
            continue;
          }
          if (task.asset.kind === 'directory') {
            const target = await stat(task.target);
            if (!target) {
              task.targetIdentity = undefined;
              await this.createTarget(task);
            } else if (task.stage !== 'ready') {
              await this.directoryTransfer.verifySource(task);
              await this.directoryTransfer.removeTarget(task);
              task.targetIdentity = undefined;
              await this.createTarget(task);
            }
            await this.finish(task);
            continue;
          }
          const target = await stat(task.target),
            source = await stat(task.source);
          if (!target) {
            if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('源文件缺失或已变更，不能恢复');
            task.targetIdentity = undefined;
            task.digest = undefined;
            await this.createTarget(task);
            await this.finish(task);
            continue;
          }
          if (!task.targetIdentity && source && unchanged(source, task.sourceIdentity) && sameFile(source, target)) task.targetIdentity = target;
          if (!task.targetIdentity || !sameFile(target, task.targetIdentity)) throw new Error('目标归属无法确认，请检查后处理，软件不会删除该文件');
          if (!task.digest) {
            if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('无法核验源文件');
            const digest = await this.digest(task.source);
            if (digest !== (await this.digest(task.target))) {
              await fs.unlink(task.target);
              task.targetIdentity = undefined;
              await this.createTarget(task);
              await this.finish(task);
              continue;
            }
            task.digest = digest;
            await this.save(task, 'ready');
          }
          await this.finish(task);
        } catch (e) {
          await this.save(task, 'needs-review', (e as Error).message);
        }
      }
    });
  }
}
