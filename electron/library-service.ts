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

  // 返回资料项的实际位置，原地索引使用源目录，并同步缺失或恢复状态。
  async pathForAsset(id: number): Promise<string> {
    // 已移除的记录不能继续通过资料库打开。
    const a = await this.asset(id);
    if (a.state === 'deleted') throw new Error(a.storageMode === 'reference' ? '文件夹索引已移除' : '文件已移入回收站');
    // 原地索引只访问保存的绝对源路径，避免误用逻辑分类路径或被符号链接重定向。
    const p = a.storageMode === 'reference' ? a.sourcePath : await this.checkedPath(a.libraryId, a.relativePath);
    const s = await stat(p);
    if (s && a.storageMode === 'reference' && path.relative(p, await fs.realpath(p)) !== '') throw new Error('原文件夹路径已被重定向');
    if (s && (await fs.lstat(p)).isDirectory() !== (a.kind === 'directory')) throw new Error('资料项类型与实际路径不一致，请检查文件或文件夹');
    // 文件夹被外部移动时保留搜索记录，恢复到原位置后重新标记为可用。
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
    // 打开、定位和内部文件索引统一使用实际路径。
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

  // 重新扫描文件夹并报告实时统计，扫描成功后一次替换索引，失败时保留旧索引。
  async refreshFolderIndex(id: number): Promise<Asset> {
    // 扫描与导入互斥，防止两次更新覆盖相同资料项。
    return this.exclusive(
      // 为重新扫描创建临时进度任务，不创建任何文件搬运任务。
      async () => {
        // 校验资料类型和原目录，目录离线时保留已有记录。
        const a = await this.asset(id);
        if (a.kind !== 'directory') throw new Error('只能更新文件夹的内部文件索引');
        const root = await this.pathForAsset(a.id);
        const task: FileTask = {
          id: randomUUID(), kind: 'import', libraryId: a.libraryId, assetId: a.id,
          source: root, target: root, sourceIdentity: (await stat(root))!,
          asset: { ...a }, stage: 'planned', createdAt: new Date().toISOString()
        };
        this.activeId = task.id;
        try {
          // 遍历原目录，统计新增、现有文件及容量，并检查用户取消请求。
          const entries = await this.scanFolder(root, task);
          this.checkCancelled();
          // 扫描结束才提交完整清单，使删除、改名和新增文件同步生效。
          const updated = await dataStore.request<Asset>({
            operation: 'indexDirectory', assetId: a.id, entries,
            modifiedAt: new Date((await fs.stat(root)).mtimeMs).toISOString()
          });
          task.stage = 'done';
          this.notify({ ...task, entries: undefined });
          return updated;
        } catch (error) {
          // 取消或扫描失败不修改旧索引，向界面报告结果以便再次扫描。
          task.stage = this.cancelled ? 'cancelled' : 'failed';
          task.error = (error as Error).message;
          this.notify({ ...task, entries: undefined });
          throw error;
        }
      });
  }

  // 检查来源自身属性和已纳管路径，立即准备队列，文件夹内容留待确认后扫描。
  async prepare(libraryId: number, sources: string[]): Promise<PreparedImport[]> {
    // 校验目标资料库和批量选择数量，再准备分类与资料库信息。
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
    // 按实际路径去重，避免重复索引或移动已由文件夹索引覆盖的内部文件。
    for (const source of [...new Set(sources)]) {
      if (typeof source !== 'string' || !path.isAbsolute(source)) throw new Error('文件路径无效');
      const s = await stat(source);
      if (!s) throw new Error('文件不存在：' + source);
      const canonical = await fs.realpath(source);
      const kind = (await fs.lstat(source)).isDirectory() ? 'directory' : 'file';
      if (kind === 'directory' && libs.some(l => path.relative(canonical, l.root) === '' || within(canonical, l.root))) throw new Error('不能导入资料库根目录或包含资料库的上级目录');
      let existing = await dataStore.request<Asset | undefined>({ operation: 'assetAtSource', source: canonical });
      if (existing && path.relative(canonical, existing.sourcePath) !== '' && within(canonical, existing.sourcePath)) throw new Error('文件夹包含已单独纳管的资料项，不能整体导入');
      // 未被原地索引覆盖时，再检查资料库内已经归档的文件和目录。
      for (const l of libs) {
        if (existing) break;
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
      // 准备阶段不遍历文件夹，避免大目录阻塞导入队列打开。
      result.push({
        kind,
        source: canonical,
        fileName,
        size: existing?.size ?? (kind === 'file' ? s.size : undefined),
        categoryId: categories.find(c => c.name === category)!.id,
        existing
      });
    }
    // 同批选择父目录和内部文件时，仅保留父目录，避免内部文件被单独移动。
    return result.filter(
      // 判断当前来源是否已由同批选择的父目录覆盖。
      item => {
        // 仅保留没有父目录覆盖的来源。
        return !result.some(
          // 查找包含当前来源的文件夹。
          parent => {
            // 文件夹索引覆盖它的全部内部文件。
            return parent !== item && parent.kind === 'directory' && within(parent.source, item.source);
          });
      });
  }

  // 扫描文件夹时报告累计数量和容量，并限制通知频率以保持界面响应。
  private async scanFolder(root: string, task: FileTask): Promise<NonNullable<FileTask['entries']>> {
    // 开始扫描即发送零值进度，界面无需提前等待完整统计。
    task.scanProgress = { files: 0, directories: 0, size: 0 };
    this.notify({ ...task, entries: undefined });
    let lastNotified = Date.now();
    // 扫描只读文件属性；每个节点检查取消，每隔一段时间推送累计进度。
    const entries = await scanDirectoryAsset(root,
      // 用户取消时立即中断目录遍历并保留原文件。
      () => {
        // 扫描和重新扫描共用当前任务的取消状态。
        this.checkCancelled();
      },
      // 将扫描数量与容量更新到任务，不为每个文件触发界面刷新。
      progress => {
        // 累计统计始终更新，通知最多每 150 毫秒一次。
        task.scanProgress = progress;
        task.asset.size = progress.size;
        const now = Date.now();
        if (now - lastNotified >= 150) {
          lastNotified = now;
          this.notify({ ...task, entries: undefined });
        }
      });
    // 扫描完成后补发最终统计，短任务和空文件夹也能展示准确结果。
    task.stage = 'ready';
    this.notify({ ...task, entries: undefined });
    return entries;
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

  // 导入时将独立文件移动归档，文件夹则仅建立原地索引。
  async importFile(libraryId: number, source: string, categoryId: number, value: Metadata, taskId = randomUUID(), options: ImportOptions = {}): Promise<Asset> {
    // 校验索引选项，避免将错误配置写入持久化记录。
    if (!object(options) || options.skipImageIndex !== undefined && typeof options.skipImageIndex !== 'boolean') throw new Error('图片索引选项必须是布尔值');
    // 导入与其他文件操作互斥，避免分类或记录在提交期间变化。
    return this.exclusive(
      // 根据来源类型选择移动归档或原地索引。
      async () => {
        // 准备来源，并直接返回已有记录，防止移动已索引文件夹内的文件。
        this.activeId = taskId;
        const p = (await this.prepare(libraryId, [source]))[0];
        if (p.existing) return p.existing;
        if (p.kind !== 'directory' && options.skipImageIndex) throw new Error('跳过图片索引仅适用于文件夹导入');
        // 文件夹走独立索引事务，整个流程不创建副本或清理源目录。
        if (p.kind === 'directory') return this.referenceTask('import', libraryId, p.source, categoryId, p.fileName, metadata(value), taskId, undefined, options);
        return this.transfer('import', libraryId, p.source, categoryId, p.fileName, metadata(value), undefined, taskId, options);
      });
  }

  // 更新名称和分类；原地索引只修改记录，归档资料继续执行文件移动。
  async relocate(id: number, categoryId: number, newName: string, taskId = randomUUID()): Promise<Asset> {
    // 与导入、删除保持互斥，避免同一记录被同时修改。
    return this.exclusive(
      // 按资料存储方式更新逻辑分类或实际文件位置。
      async () => {
        // 校验新名称并省略没有变化的请求。
        const a = await this.asset(id);
        newName = filename(newName);
        if (categoryId === a.categoryId && newName === a.fileName) return a;
        // 原地索引即使源盘离线也允许修改显示名称与分类。
        if (a.storageMode === 'reference') return this.referenceTask(categoryId === a.categoryId ? 'rename' : 'move', a.libraryId, a.sourcePath, categoryId, newName, metadata(a), taskId, a);
        const source = await this.pathForAsset(id);
        return this.transfer(categoryId === a.categoryId ? 'rename' : 'move', a.libraryId, source, categoryId, newName, metadata(a), a, taskId);
      });
  }

  // 为原地文件夹导入、改名、换分类或移除索引创建可恢复的记录事务。
  private async referenceTask(kind: FileTask['kind'], libraryId: number, source: string, categoryId: number, name: string, m: Metadata, taskId: string, previous?: Asset, options: ImportOptions = {}): Promise<Asset> {
    // 校验任务与分类；此处的分类路径仅用于记录组织，不用于创建实际目录。
    if (!/^[a-f0-9-]{36}$/i.test(taskId)) throw new Error('无效的任务 ID');
    this.activeId = taskId;
    const categories = await dataStore.request<Category[]>({ operation: 'categories', libraryId });
    const category = categories.find(
      // 只允许使用所属资料库的分类。
      c => {
        // 匹配用户选择的分类 ID。
        return c.id === positiveId(categoryId);
      });
    if (!category) throw new Error('分类不属于此资料库，请选择或新增分类');
    // 同名源文件夹可独立索引，只为显示名称增加后缀，不改动源目录。
    const original = filename(name);
    let relativePath = '';
    for (let suffix = 0; suffix < 100000; suffix++) {
      this.checkCancelled();
      name = suffix ? filename(original + ' (' + suffix + ')') : original;
      relativePath = category.name + '/' + name;
      const collision = await dataStore.request<Asset | undefined>({ operation: 'assetByPath', libraryId, relativePath });
      if (!collision || collision.id === previous?.id || kind === 'delete') break;
      if (suffix === 99999) throw new Error('同名资料过多');
    }
    // 新导入才需要读取源目录属性，修改或移除已有索引不要求源盘在线。
    const sourceIdentity = previous ? { dev: 0, ino: 0, size: previous.size, mtimeMs: Date.parse(previous.modifiedAt) } : await stat(source);
    if (!sourceIdentity) throw new Error('源文件夹不存在');
    const task: FileTask = {
      id: taskId, kind, libraryId, assetId: previous?.id, source, target: source, sourceIdentity,
      stage: 'planned', createdAt: new Date().toISOString(),
      asset: {
        ...m, kind: 'directory', storageMode: 'reference', libraryId, categoryId, relativePath, fileName: name,
        originalName: previous?.originalName || path.basename(source), sourcePath: source,
        skipImageIndex: previous?.skipImageIndex ?? options.skipImageIndex ?? false,
        size: previous?.size ?? 0, importedAt: previous?.importedAt || new Date().toISOString(),
        modifiedAt: previous?.modifiedAt || new Date(sourceIdentity.mtimeMs).toISOString(),
        state: kind === 'delete' ? 'deleted' : previous?.state || 'active'
      }
    };
    // 先保存任务，使扫描中断后可从原目录恢复；绝不进入搬运和清理流程。
    await dataStore.request({ operation: 'taskBegin', task });
    this.notify({ ...task, entries: undefined });
    try {
      return await this.finishReference(task);
    } catch (error) {
      // 提交回包丢失时仍保留原任务状态，恢复时按任务 ID 检查已提交结果。
      if (this.cancelled) await this.save(task, 'cancelled', (error as Error).message);
      throw error;
    }
  }

  // 完成原地索引事务，仅扫描目录属性，并原子保存资料、内部索引和完成状态。
  private async finishReference(task: FileTask): Promise<Asset> {
    // 已提交事务直接返回原记录，避免重启或回包丢失造成重复索引。
    const persisted = await dataStore.request<FileTask | undefined>({ operation: 'taskDetail', id: task.id });
    if (persisted?.stage === 'done' && persisted.assetId) return this.asset(persisted.assetId);
    // 新导入使用当前目录清单；名称和分类变更保留已有内部文件索引。
    if (task.kind === 'import') {
      const current = await stat(task.source);
      if (!current || !sameFile(current, task.sourceIdentity) || path.relative(task.source, await fs.realpath(task.source)) !== '') throw new Error('源文件夹缺失或已被替换，请重新导入');
      // 确认导入之后边扫描边统计，通过任务通知显示累计数量和容量。
      const entries = await this.scanFolder(task.source, task);
      // 将新清单交给提交事务一次性保存，无需持久化搬运校验清单。
      task.entries = entries;
      task.asset.modifiedAt = new Date(current.mtimeMs).toISOString();
    }
    // 最后一次取消检查发生在原子提交之前，提交完成后不触碰源文件夹。
    this.checkCancelled();
    const a = await dataStore.request<Asset>({ operation: 'commit', task });
    task.assetId = a.id;
    task.stage = 'done';
    this.notify({ ...task, entries: undefined });
    return a;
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

  // 创建文件目标时优先直接重命名，仅跨文件系统才复制并校验；目录沿用专用搬运流程。
  private async createTarget(task: FileTask): Promise<void> {
    // 按资料类型分流，并验证源文件仍与任务计划一致。
    if (task.asset.kind === 'directory') return this.createDirectoryTarget(task);
    const original = task.asset.fileName, ext = path.extname(original), stem = original.slice(0, original.length - ext.length);
    const category = task.asset.relativePath.split('/')[0];
    const source = await stat(task.source);
    if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('源文件已变更，请重新导入');
    // 独占保留目标名称，普通文件和资料记录的同名冲突都不能覆盖。
    for (let suffix = 0; suffix < 100000; suffix++) {
      this.checkCancelled();
      const name = suffix ? filename(stem + ' (' + suffix + ')' + ext) : original;
      task.asset.fileName = name;
      task.asset.relativePath = category + '/' + name;
      task.target = await this.checkedPath(task.libraryId, task.asset.relativePath);
      if (task.target === task.source || await dataStore.request({ operation: 'assetByPath', libraryId: task.libraryId, relativePath: task.asset.relativePath })) continue;
      try {
        // 重命名成功后不读取文件内容；系统确认跨盘时才进入复制分支。
        if (await this.renameTarget(task)) return;
        await this.copyTarget(task);
        return;
      } catch (error) {
        // 独占创建遇到同名文件时继续分配名称，其余错误交给任务回退处理。
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && !task.targetIdentity && !task.reservationIdentity) continue;
        throw error;
      }
    }
    throw new Error('同名文件过多，无法分配目标名称');
  }

  // 为目标名称创建本任务的占位文件，然后直接重命名；跨盘时撤销占位并返回复制分支。
  private async renameTarget(task: FileTask): Promise<boolean> {
    // 先保存移动意图，重命名与存储提交之间中断时可通过源文件身份恢复。
    task.transferMode = 'rename';
    task.reservationIdentity = undefined;
    task.targetIdentity = undefined;
    await this.save(task, 'planned');
    const reservation = await fs.open(task.target, 'wx');
    try {
      // 持久化占位归属后再移动，Windows 下必须先关闭占位句柄。
      task.reservationIdentity = identity(await reservation.stat());
      await this.save(task, 'planned');
    } finally {
      await reservation.close();
    }
    // 移动前再次核验源文件和占位归属，拒绝覆盖被外部替换的路径。
    const source = await stat(task.source), target = await stat(task.target);
    if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('源文件已变更，请重新导入');
    if (!target || !unchanged(target, task.reservationIdentity!)) throw new Error('目标占位文件已被替换，保留文件等待检查');
    this.checkCancelled();
    try {
      await fs.rename(task.source, task.target);
    } catch (error) {
      // 只有跨文件系统错误才退回复制，权限或磁盘错误必须直接报告。
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      const current = await stat(task.target);
      if (!current || !unchanged(current, task.reservationIdentity!)) throw new Error('目标占位文件已被替换，不能退回复制');
      await fs.unlink(task.target);
      task.reservationIdentity = undefined;
      task.transferMode = 'copy';
      await this.save(task, 'planned');
      return false;
    }
    // 重命名保留文件身份、容量和修改时间，无需计算整份内容摘要。
    task.targetIdentity = await stat(task.target);
    if (!task.targetIdentity || !unchanged(task.targetIdentity, task.sourceIdentity)) throw new Error('移动后的文件身份不一致，保留文件等待检查');
    await syncDirectory(path.dirname(task.target));
    if (path.dirname(task.source) !== path.dirname(task.target)) await syncDirectory(path.dirname(task.source));
    await this.save(task, 'ready');
    return true;
  }

  // 跨文件系统独占创建目标并分块复制，校验完整内容后保留源文件等待提交。
  private async copyTarget(task: FileTask): Promise<void> {
    // 保存复制模式并记录目标归属，失败时只允许移除本任务创建的副本。
    task.transferMode = 'copy';
    await this.save(task, 'planned');
    const handle = await fs.open(task.target, 'wx');
    try {
      task.targetIdentity = identity(await handle.stat());
      await this.save(task, 'target-created');
      const reader = await fs.open(task.source, 'r');
      try {
        // 分块复制并响应取消，不将大文件完整加载到内存。
        const buffer = Buffer.alloc(1024 * 1024);
        let position = 0;
        while (true) {
          this.checkCancelled();
          const { bytesRead } = await reader.read(buffer, 0, buffer.length, position);
          if (!bytesRead) break;
          let written = 0;
          while (written < bytesRead) written += (await handle.write(buffer, written, bytesRead - written, position + written)).bytesWritten;
          position += bytesRead;
        }
        // 使用复制时的可写句柄同步数据，满足 Windows 的权限要求。
        await handle.sync();
      } finally {
        // 读取或同步失败时也释放源文件句柄。
        await reader.close();
      }
    } finally {
      // 目标句柄关闭后再进行校验和任务提交。
      await handle.close();
    }
    // 跨盘复制核验两端内容与源文件属性，提交前不删除来源。
    this.checkCancelled();
    task.digest = await this.digest(task.source);
    if (task.digest !== await this.digest(task.target)) throw new Error('文件内容校验失败，源文件保留');
    const source = await stat(task.source);
    if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('复制期间源文件发生变化');
    task.targetIdentity = await stat(task.target);
    await syncDirectory(path.dirname(task.target));
    await this.save(task, 'ready');
  }

  // 未提交的直接移动失败或被取消时，独占恢复源路径，绝不删除唯一的数据文件。
  private async rollbackRename(task: FileTask): Promise<void> {
    // 如果目标仍是原占位，只移除本任务的空文件，来源保持不变。
    const target = await stat(task.target);
    if (!target) return;
    if (task.reservationIdentity && unchanged(target, task.reservationIdentity)) {
      await fs.unlink(task.target);
      return;
    }
    // 数据已经移动时先核验其原身份，拒绝覆盖重新出现的源文件。
    if (!unchanged(target, task.sourceIdentity)) throw new Error('移动目标已变更，保留文件等待人工检查');
    const parent = path.dirname(task.source);
    if (path.relative(parent, await fs.realpath(parent)) !== '') throw new Error('源目录已被重定向，不能回退移动');
    const source = await stat(task.source);
    if (!task.rollbackIdentity) {
      if (source) throw new Error('源位置已有文件，移动目标保留，不能自动回退');
      // 独占源名称并保存占位归属，回退中断后仍能安全恢复。
      const reservation = await fs.open(task.source, 'wx');
      try {
        task.rollbackIdentity = identity(await reservation.stat());
        await this.save(task);
      } finally {
        await reservation.close();
      }
    } else if (!source || !unchanged(source, task.rollbackIdentity)) {
      throw new Error('回退源位置已变更，保留移动目标等待检查');
    }
    // 只将数据重命名到本任务创建的源占位，不执行复制或内容摘要。
    const currentTarget = await stat(task.target), currentSource = await stat(task.source);
    if (!currentTarget || !unchanged(currentTarget, task.sourceIdentity) || !currentSource || !unchanged(currentSource, task.rollbackIdentity!)) throw new Error('回退期间文件已变更');
    await fs.rename(task.target, task.source);
    await syncDirectory(parent);
    if (parent !== path.dirname(task.target)) await syncDirectory(path.dirname(task.target));
  }

  // 核验目标归属，直接重命名检查原文件身份，复制和历史任务继续校验摘要。
  private async verifyTarget(task: FileTask): Promise<void> {
    // 验证目标仍位于所属资料库，防止任务路径被替换。
    const target = await this.checkedPath(task.libraryId, task.asset.relativePath);
    if (target !== task.target) throw new Error('任务目标路径不一致');
    if (task.asset.kind === 'directory') {
      await this.directoryTransfer.verify(task);
      return;
    }
    const s = await stat(target);
    // 同盘移动没有复制内容，核对身份、大小和修改时间即可。
    if (task.transferMode === 'rename') {
      if (!s || !unchanged(s, task.sourceIdentity)) throw new Error('移动目标缺失或已变更，需人工检查');
      return;
    }
    // 复制和历史硬链接任务必须核验完整摘要。
    if (!s || !task.targetIdentity || !sameFile(s, task.targetIdentity) || !task.digest || (await this.digest(target)) !== task.digest) throw new Error('目标文件缺失或已变更，需人工检查');
  }

  // 提交已就绪的资料记录；直接移动只完成任务，复制成功后才清理源文件。
  private async finish(task: FileTask): Promise<Asset> {
    // 取消与目标校验发生在资料提交前，失败时可回退直接移动。
    this.checkCancelled();
    await this.verifyTarget(task);
    if (task.asset.kind === 'directory') {
      await this.directoryTransfer.verifySource(task);
      await this.directoryTransfer.verify(task, true);
    }
    // 原子提交资料与任务状态，提交回包丢失时由持久化状态判断是否回退。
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
    // 复制任务提交后取消则暂缓删除来源；直接移动没有额外来源需要清理。
    if (this.cancelled && task.transferMode !== 'rename') {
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
    // 完成重命名任务或清理已提交的复制来源。
    await this.cleanupSource(task);
    return this.asset(a.id);
  }

  // 完成已提交任务，直接移动绝不删除重新出现的源路径，复制任务核验后清理来源。
  private async cleanupSource(task: FileTask): Promise<void> {
    // 验证目标有效后才能结束任务或删除复制来源。
    try {
      await this.verifyTarget(task);
      if (task.asset.kind === 'directory') await this.directoryTransfer.cleanupSource(task);
      // 重命名已移走来源，原位置的新文件属于用户，不能当作待清理副本。
      const source = task.asset.kind === 'directory' || task.transferMode === 'rename' ? undefined : await stat(task.source);
      if (source) {
        if (!unchanged(source, task.sourceIdentity) || (await this.digest(task.source)) !== task.digest) throw new Error('源文件已变更，保留源文件等待人工检查');
        // Recheck both identities immediately before unlinking.
        const last = await stat(task.source);
        if (!last || !unchanged(last, task.sourceIdentity)) throw new Error('源文件已变更');
        await fs.unlink(task.source);
        await syncDirectory(path.dirname(task.source));
      }
      // 目标和资料记录均已就绪，恢复正常状态并结束任务。
      await dataStore.request({
        operation: 'state',
        id: task.assetId!,
        state: 'active'
      });
      await this.save(task, 'done');
    } catch (e) {
      // 复制清理或目标校验失败时保留文件，持久化原因供后续恢复。
      await dataStore.request({
        operation: 'state',
        id: task.assetId!,
        state: 'pending-cleanup'
      });
      await this.save(task, 'pending-cleanup', (e as Error).message);
    }
  }

  // 失败时按持久化提交状态回退直接移动或清理副本，绝不误删唯一的数据文件。
  private async failed(task: FileTask, error: Error): Promise<never> {
    // 提交回包丢失也可能已成功提交，必须先读取状态再决定是否回退。
    let persisted: FileTask | undefined;
    try {
      persisted = (await dataStore.request<FileTask[]>({
        operation: 'tasks'
      })).find(t => t.id === task.id);
    } catch {
      // 状态不可读时保留所有路径，避免将已提交文件移回或删除。
      throw new Error(error.message + '；任务记录暂不可读，保留全部文件，重启后恢复');
    }
    if (persisted && ['committed', 'pending-cleanup'].includes(persisted.stage)) {
      // 已提交事务保留目标，恢复时仅检查并结束任务。
      await this.save(persisted, 'pending-cleanup', error.message);
      if (persisted.assetId) await dataStore.request({
        operation: 'state',
        id: persisted.assetId,
        state: 'pending-cleanup'
      });
      throw error;
    }
    try {
      // 未提交的重命名任务恢复原位置，复制任务只删除归属明确的目标副本。
      await this.checkedPath(task.libraryId, task.asset.relativePath);
      if (task.transferMode === 'rename') {
        await this.rollbackRename(task);
        await this.save(task, this.cancelled ? 'cancelled' : 'failed', error.message);
        throw error;
      }
      if (task.asset.kind === 'directory') await this.directoryTransfer.removeTarget(task);
      const target = task.asset.kind === 'directory' ? undefined : await stat(task.target);
      if (target) {
        if (!task.targetIdentity || !sameFile(target, task.targetIdentity)) throw new Error('目标归属无法确认，保留文件等待人工检查');
        await fs.unlink(task.target);
      }
      await this.save(task, this.cancelled ? 'cancelled' : 'failed', error.message);
    } catch (cleanup) {
      // 回退成功后的原错误直接返回；回退受阻时保留文件并标记需检查。
      if (cleanup === error && ['cancelled', 'failed'].includes(task.stage)) throw error;
      await this.save(task, 'needs-review', error.message + '；' + (cleanup as Error).message);
    }
    throw error;
  }

  // 根据重命名前持久化的文件身份恢复同盘任务，或完成中断的回退。
  private async recoverRename(task: FileTask): Promise<void> {
    // 回退已经开始时只恢复源位置，不能再次把用户取消的移动提交。
    const source = await stat(task.source), target = await stat(task.target);
    if (task.rollbackIdentity) {
      if (target) await this.rollbackRename(task);
      else if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('回退文件缺失或已变更');
      await this.save(task, 'failed', task.error || '已恢复中断的移动回退，可重新导入');
      return;
    }
    // 重命名已经完成但任务阶段尚未保存时，通过原文件身份补记就绪状态。
    if (target && unchanged(target, task.sourceIdentity)) {
      task.targetIdentity = target;
      await this.save(task, 'ready');
      await this.finish(task);
      return;
    }
    // 尚未移动时只移除本任务的空占位，重新执行移动或跨盘复制。
    if (!source || !unchanged(source, task.sourceIdentity)) throw new Error('源文件缺失或已变更，不能恢复移动');
    if (target) {
      if (!task.reservationIdentity || !unchanged(target, task.reservationIdentity)) throw new Error('目标归属无法确认，保留文件等待检查');
      await fs.unlink(task.target);
    }
    task.reservationIdentity = undefined;
    task.targetIdentity = undefined;
    await this.createTarget(task);
    await this.finish(task);
  }

  // 移除原地文件夹的索引记录，归档资料则按原流程移入系统回收站。
  async delete(id: number): Promise<void> {
    // 删除与其他文件操作互斥，避免删除正在更新的资料。
    return this.exclusive(
      // 根据存储模式选择仅移除索引或删除实际归档文件。
      async () => {
        // 原地索引允许源盘离线时移除，绝不调用回收站或删除源目录。
        const a = await this.asset(id);
        if (a.state === 'deleted') throw new Error('资料项已删除');
        if (a.storageMode === 'reference') {
          await this.referenceTask('delete', a.libraryId, a.sourcePath, a.categoryId, a.fileName, metadata(a), randomUUID(), a);
          return;
        }
        // 归档文件先保存删除任务，再交由系统回收站处理。
        const source = await this.pathForAsset(id);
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
          // 回收站失败时保留资料记录，并按实际文件是否存在标记任务。
          const stillThere = await stat(source);
          await this.save(task, stillThere ? 'failed' : 'needs-review', (e as Error).message);
          throw e;
        }
      });
  }

  // 恢复未完成任务，原地索引仅重建记录，历史搬运任务继续校验和清理。
  async recover(onlyId?: string): Promise<void> {
    // 恢复时阻止其他导入或删除任务修改相同资料。
    return this.exclusive(
      // 遍历未完成任务并按其持久化存储方式恢复。
      async () => {
        // 从持久化存储读取任务，已结束的任务无需再次执行。
        const tasks = await dataStore.request<FileTask[]>({
          operation: 'tasks'
        });
        for (const summary of tasks) {
          // 显式重试只处理指定任务，启动恢复处理所有未完成任务。
          if (onlyId && summary.id !== onlyId || terminal.has(summary.stage)) continue;
          const task = await dataStore.request<FileTask>({
            operation: 'taskDetail',
            id: summary.id
          });
          if (onlyId && task.id !== onlyId || terminal.has(task.stage)) continue;
          this.activeId = task.id;
          this.cancelled = false;
          try {
            // 原地索引提前分流，确保任何恢复阶段都不会进入源目录清理逻辑。
            if (task.asset.storageMode === 'reference') {
              await this.finishReference(task);
              continue;
            }
            // 归档任务需要所属资料库在线，并验证实际目标位置。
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
            // 新同盘任务按重命名记录恢复，历史任务继续使用摘要与清单流程。
            if (task.transferMode === 'rename') {
              await this.recoverRename(task);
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
            // 无法恢复时记录原因，保留现有文件供用户检查和重试。
            await this.save(task, 'needs-review', (e as Error).message);
          }
        }
      });
  }
}
