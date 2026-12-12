import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { JsonlStore, type RecordChange, type RecordType, type Counters } from './jsonl-store';
import { metadata, filename, positiveId, object } from './validation';
import { isImageFile } from './index-policy';
import { getWorkerPath } from './storage-path';
import { emptyMetadata } from './storage-types';
import type { Asset, AssetInput, Category, DirectoryEntry, FileTask, IndexedFile, IndexedFilePage, LegacyRecord, Library, SearchHit, SearchPage, SearchQuery, StorageCommand, StorageInfo } from './storage-types';
type StoredAsset = AssetInput & {
  id: number;
};
type Fields = {
  fields: string[];
  text: string;
};
const terminal = new Set(['done', 'cancelled', 'failed']);
const stages = new Set(['planned', 'target-created', 'ready', 'committed', 'pending-cleanup', 'done', 'failed', 'cancelled', 'needs-review']);
const normalized = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function relativeFile(p: string): void {
  if (typeof p !== 'string' || path.isAbsolute(p) || p.split('/').some(s => !s || s === '.' || s === '..' || s.includes('\0'))) {throw new Error('无效的内部文件路径');}
}

function validEntry(entry: DirectoryEntry): void {
  relativeFile(entry.relativePath);
  if (!['file', 'directory'].includes(entry.kind) || !object(entry.sourceIdentity) || !Number.isSafeInteger(entry.sourceIdentity.size) || entry.sourceIdentity.size < 0 || !Number.isFinite(entry.sourceIdentity.dev) || !Number.isFinite(entry.sourceIdentity.ino)) {throw new Error('文件操作清单格式错误');}
  new Date(entry.sourceIdentity.mtimeMs).toISOString();
}

export class StorageEngine {
  private assetFields = new Map<number, Fields>();
  private fileFields = new Map<number, Fields>();
  private filesByAsset = new Map<number, Map<string, IndexedFile>>();
  private assetPaths = new Map<string, number>();
  private order: number[] | null = null;

  constructor(readonly store: JsonlStore) {}

  async load(): Promise<void> {
    await this.store.load();
    try {
      this.validateState();
      this.rebuild();
    } catch (e) {
      await this.store.close(false);
      throw e;
    }
  }

  private assetPath(libraryId: number, p: string): string {
    return libraryId + ':' + normalized(p);
  }

  private rows<T>(type: RecordType): T[] {
    return this.store.values<T>(type);
  }

  // 验证资料元信息及存储模式，纯记录不关联路径，原地索引必须指向文件夹。
  private checkAsset(a: StoredAsset): void {
    // 校验资料标识与元信息，避免无效记录写入日志。
    positiveId(a.id);
    positiveId(a.libraryId);
    positiveId(a.categoryId);
    metadata(a);
    // 普通文件使用归档路径，文件夹只能使用原地索引路径。
    if (a.kind === 'directory' && a.storageMode !== 'reference') {throw new Error('文件夹仅支持原地索引');}
    if (a.storageMode !== undefined && !['managed', 'reference', 'record'].includes(a.storageMode)) {throw new Error('资料存储模式无效');}
    if (a.storageMode === 'reference' && (a.kind !== 'directory' || typeof a.sourcePath !== 'string' || !path.isAbsolute(a.sourcePath) || a.sourcePath.includes('\0'))) {throw new Error('原地索引必须使用文件夹绝对路径');}
    if (a.skipImageIndex !== undefined && typeof a.skipImageIndex !== 'boolean') {throw new Error('图片索引选项无效');}
    if (a.kind !== 'directory' && a.skipImageIndex) {throw new Error('图片索引选项仅适用于文件夹');}
    if (!['file', 'directory'].includes(a.kind) || !['active', 'pending-cleanup', 'missing', 'deleted'].includes(a.state) || !Number.isSafeInteger(a.size) || a.size < 0) {throw new Error('资产类型、状态或大小无效');}
    // 原地索引的分类路径用于逻辑组织，仍需符合所属资料库的分类规则。
    const category = this.store.get<Category>('category', a.categoryId);
    if (!this.store.get<Library>('library', a.libraryId) || !category || category.libraryId !== a.libraryId) {throw new Error('分类不属于所属资料库');}
    // 纯记录不能伪造实际路径、文件容量或文件状态。
    if (a.storageMode === 'record' && (a.kind !== 'file' || a.relativePath !== '' || a.sourcePath !== '' || a.size !== 0 || a.state !== 'active')) {throw new Error('纯记录只能保存文件名供搜索');}
    filename(a.fileName);
    if ((a.storageMode !== 'record' && a.relativePath !== category.name + '/' + a.fileName) || typeof a.originalName !== 'string' || typeof a.sourcePath !== 'string') {throw new Error('资产路径格式错误');}
    if (!Number.isFinite(Date.parse(a.importedAt)) || !Number.isFinite(Date.parse(a.modifiedAt))) {throw new Error('资产时间无效');}
  }

  // 校验文件及原地索引任务，拒绝纯名称记录操作和任何文件夹搬运任务。
  private checkTask(task: FileTask): void {
    // 检查任务格式和所属资料库，确保后续记录提交有效。
    if (typeof task.id !== 'string' || !['import', 'rename', 'move', 'delete'].includes(task.kind) || !stages.has(task.stage) || !object(task.asset) || typeof task.source !== 'string' || typeof task.target !== 'string') {throw new Error('文件任务格式错误');}
    // 纯记录不能创建搬运、删除或其他文件任务。
    if (task.asset.storageMode === 'record') {throw new Error('纯记录仅供搜索，不支持文件操作');}
    // 文件夹任务只更新索引记录，实际源路径与目标路径必须相同。
    if (task.asset.kind === 'directory' && (task.asset.storageMode !== 'reference' || task.source !== task.target)) {throw new Error('文件夹仅支持原地索引，不能搬运');}
    positiveId(task.libraryId);
    if (!this.store.get<Library>('library', task.libraryId)) {throw new Error('文件任务所属资料库不存在');}
  }

  // 验证资料、内部索引与任务的关联，不再读取文件夹搬运清单。
  private validateState(): void {
    // 数值记录必须与 ID 计数器对应，避免载入损坏记录。
    for (const type of ['library', 'category', 'asset', 'file', 'legacy'] as const) {for (const [id, value] of this.store.records.get(type)!) {
      if (!object(value) || value.id !== Number(id) || Number(id) > this.store.counters[type]) {throw new Error(type + ' 记录 ID 与计数器不一致');}
    }}
    // 核验资料库和分类，拒绝重复路径和失效关联。
    const roots = new Set<string>();
    for (const l of this.rows<Library>('library')) {
      if (typeof l.root !== 'string' || !path.isAbsolute(l.root) || typeof l.name !== 'string' || roots.has(normalized(l.root))) {throw new Error('资料库记录无效或重复');}
      roots.add(normalized(l.root));
    }
    const categoryKeys = new Set<string>();
    for (const c of this.rows<Category>('category')) {
      filename(c.name);
      const key = c.libraryId + ':' + c.name.toLowerCase();
      if (!this.store.get('library', c.libraryId) || categoryKeys.has(key)) {throw new Error('分类记录无效或重复');}
      categoryKeys.add(key);
    }
    // 有实际文件的活跃资料路径必须唯一，纯名称记录不占用路径。
    const paths = new Set<string>();
    for (const a of this.rows<StoredAsset>('asset')) {
      this.checkAsset(a);
      const key = this.assetPath(a.libraryId, a.relativePath);
      if (a.state !== 'deleted' && a.storageMode !== 'record') {
        if (paths.has(key)) {throw new Error('资产路径重复');}
        paths.add(key);
      }
    }
    // 内部文件必须属于有效的文件夹索引，名称和路径保持一致。
    const children = new Set<string>();
    for (const f of this.rows<IndexedFile>('file')) {
      relativeFile(f.relativePath);
      const a = this.store.get<StoredAsset>('asset', f.assetId),
        key = f.assetId + ':' + f.relativePath;
      if (!a || a.kind !== 'directory' || children.has(key) || f.fileName !== f.relativePath.split('/').at(-1) || !Number.isSafeInteger(f.size) || f.size < 0 || !Number.isFinite(Date.parse(f.modifiedAt))) {throw new Error('内部文件索引无效');}
      children.add(key);
    }
    // 未完成任务只能属于普通文件移动或原地索引流程。
    for (const [id, value] of this.store.records.get('task')!) {
      const task = value as FileTask;
      if (task.id !== id) {throw new Error('任务 ID 不一致');}
      this.checkTask(task);
    }
  }

  private fields(values: string[]): Fields {
    return {
      fields: values,
      text: values.join('\n').toLowerCase()
    };
  }

  // 为资料建立搜索字段，纯记录只索引名称，原地索引包含真实源目录。
  private parentFields(a: StoredAsset): Fields {
    // 历史文件名记录没有实际位置，只将名称加入搜索索引。
    if (a.storageMode === 'record') {return this.fields([a.fileName]);}
    // 根据存储方式生成可搜索的实际路径。
    const l = this.store.get<Library>('library', a.libraryId)!;
    const actualPath = a.storageMode === 'reference' ? a.sourcePath : path.join(l.root, ...a.relativePath.split('/'));
    // 同时保留分类、显示名称和用户填写的信息。
    return this.fields([a.fileName, a.relativePath, actualPath, a.title, a.company, ...a.tags, a.description, a.rawText, JSON.stringify(a.extra)]);
  }

  // 为内部文件建立名称、相对路径及真实绝对路径搜索字段。
  private childFields(f: IndexedFile): Fields {
    // 内部文件始终相对于资料项的实际根目录解析。
    const a = this.store.get<StoredAsset>('asset', f.assetId)!,
      l = this.store.get<Library>('library', a.libraryId)!;
    const root = a.storageMode === 'reference' ? a.sourcePath : path.join(l.root, ...a.relativePath.split('/'));
    // 返回搜索字段供普通搜索和正则搜索共用。
    return this.fields([f.fileName, f.relativePath, path.join(root, ...f.relativePath.split('/'))]);
  }

  // 从已验证记录重建搜索字段、资料路径和文件夹内部索引。
  private rebuild(): void {
    // 清除旧缓存，避免重载后保留已经移除的索引。
    this.assetFields.clear();
    this.fileFields.clear();
    this.filesByAsset.clear();
    this.assetPaths.clear();
    this.order = null;
    // 重建资料搜索文本，纯名称记录不加入实际文件路径索引。
    for (const a of this.rows<StoredAsset>('asset')) {
      this.assetFields.set(a.id, this.parentFields(a));
      if (a.state !== 'deleted' && a.storageMode !== 'record') {this.assetPaths.set(this.assetPath(a.libraryId, a.relativePath), a.id);}
    }
    // 按资料 ID 组织内部文件，供搜索与分页共用。
    for (const f of this.rows<IndexedFile>('file')) {
      this.fileFields.set(f.id, this.childFields(f));
      const files = this.filesByAsset.get(f.assetId) || new Map();
      files.set(f.relativePath, f);
      this.filesByAsset.set(f.assetId, files);
    }
  }

  // 原子持久化资料和内部索引，并更新相应搜索缓存。
  private async persist(changes: RecordChange[], counters: Counters = this.store.counters): Promise<void> {
    // 保存变更前的索引键，用于提交后移除失效缓存。
    const oldAssets = new Map<number, StoredAsset>(),
      oldFiles = new Map<number, IndexedFile>();
    for (const c of changes) {
      if (c.type === 'asset') {
        const a = this.store.get<StoredAsset>('asset', c.id);
        if (a) {oldAssets.set(a.id, a);}
      }
      if (c.type === 'file') {
        const f = this.store.get<IndexedFile>('file', c.id);
        if (f) {oldFiles.set(f.id, f);}
      }
    }
    // 持久化成功后才改变缓存，提交失败时保留旧搜索结果。
    await this.store.commit(changes, counters);
    for (const a of oldAssets.values()) {if (a.state !== 'deleted' && a.storageMode !== 'record') {this.assetPaths.delete(this.assetPath(a.libraryId, a.relativePath));}}
    for (const f of oldFiles.values()) {
      this.fileFields.delete(f.id);
      this.filesByAsset.get(f.assetId)?.delete(f.relativePath);
    }
    // 根据提交后的资料和文件记录重新生成缓存，纯名称记录只参与搜索。
    for (const c of changes) {
      if (c.type === 'asset') {
        this.order = null;
        const a = this.store.get<StoredAsset>('asset', c.id);
        if (a) {
          this.assetFields.set(a.id, this.parentFields(a));
          if (a.state !== 'deleted' && a.storageMode !== 'record') {this.assetPaths.set(this.assetPath(a.libraryId, a.relativePath), a.id);}
          for (const file of this.filesByAsset.get(a.id)?.values() || []) {this.fileFields.set(file.id, this.childFields(file));}
        } else {this.assetFields.delete(Number(c.id));}
      }
      if (c.type === 'file' && !c.delete) {
        const f = c.data as IndexedFile;
        this.fileFields.set(f.id, this.childFields(f));
        const files = this.filesByAsset.get(f.assetId) || new Map();
        files.set(f.relativePath, f);
        this.filesByAsset.set(f.assetId, files);
      }
    }
  }

  private asset(id: number): Asset | undefined {
    const a = this.store.get<StoredAsset>('asset', id);
    if (!a) {return undefined;}
    const l = this.store.get<Library>('library', a.libraryId)!,
      c = this.store.get<Category>('category', a.categoryId)!;
    return {
      ...a,
      libraryName: l.name,
      root: l.root,
      categoryName: c.name
    };
  }

  private taskChange(task: FileTask): RecordChange {
    this.checkTask(task);
    return {
      type: 'task',
      id: task.id,
      data: {
        ...task,
        entries: undefined
      }
    };
  }

  private fileChanges(a: StoredAsset, entries: DirectoryEntry[], counters: Counters): RecordChange[] {
    if (a.kind !== 'directory') {throw new Error('只能为文件夹建立内部文件索引');}
    const files = entries.filter(e => e.kind === 'file' && (!a.skipImageIndex || !isImageFile(e.relativePath))),
      remaining = new Set<string>(),
      changes: RecordChange[] = [];
    const existing = this.filesByAsset.get(a.id) || new Map<string, IndexedFile>();
    for (const e of files) {
      validEntry(e);
      if (remaining.has(e.relativePath)) {throw new Error('内部文件路径重复');}
      remaining.add(e.relativePath);
    }
    for (const f of existing.values()) {if (!remaining.has(f.relativePath)) {changes.push({
      type: 'file',
      id: f.id,
      delete: true
    });}}
    for (const e of files) {
      const f: IndexedFile = {
        id: existing.get(e.relativePath)?.id || ++counters.file,
        assetId: a.id,
        relativePath: e.relativePath,
        fileName: e.relativePath.split('/').at(-1)!,
        size: e.sourceIdentity.size,
        modifiedAt: new Date(e.sourceIdentity.mtimeMs).toISOString()
      };
      changes.push({
        type: 'file',
        id: f.id,
        data: f
      });
    }
    return changes;
  }

  private recent(): number[] {
    return this.order ||= this.rows<StoredAsset>('asset').sort((a, b) => compare(b.importedAt, a.importedAt) || b.id - a.id).map(a => a.id);
  }

  private async regexMatches(pattern: string, rows: {
    id: number;
    fields: string[];
  }[]): Promise<Set<number>> {
    if (pattern.length > 1000) {throw new Error('正则表达式最多 1000 个字符');}
    try {
      new RegExp(pattern, 'iu');
    } catch (e) {
      throw new Error('正则表达式无效：' + (e as Error).message);
    }
    const worker = new Worker(getWorkerPath(__dirname, 'regex-worker.js'), {
      workerData: {
        pattern,
        rows
      }
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void worker.terminate();
        reject(new Error('正则搜索超时，请简化表达式'));
      }, 5000);
      worker.once('message', (message: {
        ids?: number[];
        error?: string;
      }) => {
        clearTimeout(timer);
        void worker.terminate();
        if (message.error) {reject(new Error(message.error));}else {resolve(new Set(message.ids));}
      });
      worker.once('error', e => {
        clearTimeout(timer);
        reject(e);
      });
      worker.once('exit', code => {
        if (code !== 0) {
          clearTimeout(timer);
          reject(new Error('正则搜索进程已退出'));
        }
      });
    });
  }

  private async matching(term: string, regex: boolean, ids: Set<number>): Promise<{
    parents: Set<number>;
    files: Set<number>;
  }> {
    if (!term) {return {
      parents: ids,
      files: new Set()
    };}
    if (regex) {
      const parentRows = Array.from(ids, id => ({
        id,
        fields: this.assetFields.get(id)!.fields
      }));
      const fileRows = this.rows<IndexedFile>('file').filter(f => ids.has(f.assetId)).map(f => ({
        id: f.id,
        fields: this.fileFields.get(f.id)!.fields
      }));
      // Dedicated bounded workers keep a pathological expression out of the durable writer.
      const [parents, files] = await Promise.all([this.regexMatches(term, parentRows), this.regexMatches(term, fileRows)]);
      return {
        parents,
        files
      };
    }
    const lower = term.toLowerCase(),
      parents = new Set<number>(),
      files = new Set<number>();
    for (const id of ids) {if (this.assetFields.get(id)!.text.includes(lower)) {parents.add(id);}}
    for (const f of this.rows<IndexedFile>('file')) {if (ids.has(f.assetId) && this.fileFields.get(f.id)!.text.includes(lower)) {files.add(f.id);}}
    return {
      parents,
      files
    };
  }

  private async search(q: SearchQuery): Promise<SearchPage> {
    const eligible = new Set<number>();
    for (const id of this.recent()) {
      const a = this.store.get<StoredAsset>('asset', id)!;
      if (!q.includeDeleted && a.state === 'deleted' || q.libraryId && a.libraryId !== q.libraryId || q.company && a.company !== q.company || q.category && this.store.get<Category>('category', a.categoryId)!.name.toLowerCase() !== q.category.toLowerCase()) {continue;}
      eligible.add(id);
    }
    const {
      parents,
      files
    } = await this.matching((q.term || '').trim(), !!q.regex, eligible);
    const hits = new Set(parents);
    for (const id of files) {hits.add(this.store.get<IndexedFile>('file', id)!.assetId);}
    const ids = this.recent().filter(id => hits.has(id)),
      offset = Math.max(0, q.offset || 0),
      limit = Math.max(1, Math.min(200, q.limit || 50));
    const rows = ids.slice(offset, offset + limit).map(id => this.asset(id)!) as SearchHit[];
    if (q.term) {for (const a of rows) {if (a.kind === 'directory') {
      const matches = Array.from(this.filesByAsset.get(a.id)?.values() || []).filter(f => files.has(f.id)).sort((a, b) => compare(a.fileName, b.fileName) || compare(a.relativePath, b.relativePath) || a.id - b.id);
      a.matchedFileCount = matches.length;
      a.matchedFiles = matches.slice(0, 5);
    }}}
    return {
      rows,
      total: ids.length
    };
  }

  private async indexedFiles(assetId: number, term: string, limit: number, offset: number, regex = false): Promise<IndexedFilePage> {
    let files = Array.from(this.filesByAsset.get(assetId)?.values() || []);
    if (term) {
      if (regex) {
        const matched = await this.regexMatches(term, files.map(f => ({
          id: f.id,
          fields: this.fileFields.get(f.id)!.fields
        })));
        files = files.filter(f => matched.has(f.id));
      } else {files = files.filter(f => this.fileFields.get(f.id)!.text.includes(term.toLowerCase()));}
    }
    files.sort((a, b) => compare(a.fileName, b.fileName) || compare(a.relativePath, b.relativePath) || a.id - b.id);
    return {
      rows: files.slice(Math.max(0, offset), Math.max(0, offset) + Math.min(200, Math.max(1, limit))),
      total: files.length
    };
  }

  // 分派存储请求，并以日志事务原子保存资料、索引和任务状态。
  async command(r: StorageCommand): Promise<unknown> {
    // 关闭请求先释放存储资源，其余请求要求存储健康。
    if (r.operation === 'close') {
      await this.store.close();
      return;
    }
    this.store.assertHealthy();
    // 使用独立计数器副本，事务失败时不消耗记录 ID。
    const counters = {
      ...this.store.counters
    };
    // 按请求类型读取记录或构建需要原子持久化的变更。
    switch (r.operation) {
      case 'libraries':
        return this.rows<Library>('library').sort((a, b) => a.id - b.id);
      case 'createLibrary':
        {
          if (this.rows<Library>('library').some(l => normalized(l.root) === normalized(r.root))) {throw new Error('资料库已存在');}
          const l: Library = {
            id: ++counters.library,
            name: r.name,
            root: r.root,
            createdAt: new Date().toISOString()
          };
          const changes: RecordChange[] = [{
            type: 'library',
            id: l.id,
            data: l
          }];
          for (const name of ['视频', '漫画', '游戏', '文档', '其他']) {
            const c: Category = {
              id: ++counters.category,
              libraryId: l.id,
              name
            };
            changes.push({
              type: 'category',
              id: c.id,
              data: c
            });
          }
          await this.persist(changes, counters);
          return l;
        }
      case 'categories':
        return this.rows<Category>('category').filter(c => !r.libraryId || c.libraryId === r.libraryId).sort((a, b) => a.id - b.id);
      case 'addCategory':
        {
          const name = filename(r.name);
          if (!this.store.get('library', r.libraryId)) {throw new Error('资料库不存在');}
          if (this.rows<Category>('category').some(c => c.libraryId === r.libraryId && c.name.toLowerCase() === name.toLowerCase())) {throw new Error('分类已存在');}
          const c: Category = {
            id: ++counters.category,
            libraryId: r.libraryId,
            name
          };
          await this.persist([{
            type: 'category',
            id: c.id,
            data: c
          }], counters);
          return c;
        }
      case 'addRecord':
        {
          // 校验名称及归属，只准备记录信息，不访问任何资料文件或目录。
          positiveId(r.libraryId);
          positiveId(r.categoryId);
          if (typeof r.fileName !== 'string') {throw new Error('文件名必须是文本');}
          const name = filename(r.fileName.trim()), now = new Date().toISOString();
          const a: StoredAsset = {
            ...emptyMetadata(), id: ++counters.asset, storageMode: 'record', kind: 'file',
            libraryId: r.libraryId, categoryId: r.categoryId, fileName: name, originalName: name,
            relativePath: '', sourcePath: '', size: 0, state: 'active', importedAt: now, modifiedAt: now
          };
          this.checkAsset(a);
          // 独立提交 JSONL 事务并更新搜索缓存，不创建文件任务，也不占用归档路径。
          await this.persist([{ type: 'asset', id: a.id, data: a }], counters);
          return this.asset(a.id);
        }
      case 'deleteRecord':
        {
          // 只允许删除纯名称记录，防止误删实际文件资料的管理信息。
          positiveId(r.id);
          const a = this.store.get<StoredAsset>('asset', r.id);
          if (!a) {throw new Error('记录不存在或已删除');}
          if (a.storageMode !== 'record') {throw new Error('只能直接删除纯名称记录');}
          // 原子移除本地记录和搜索缓存，不创建文件任务，也不访问资料库目录。
          await this.persist([{ type: 'asset', id: a.id, delete: true }]);
          return;
        }
      case 'asset':
        return this.asset(r.id);
      case 'assetByPath':
        return this.asset(this.assetPaths.get(this.assetPath(r.libraryId, r.relativePath)) || 0);
      case 'assetAtSource':
        // 跨资料库检查原地索引覆盖的来源，防止内部文件被再次移动归档。
        return this.asset(this.rows<StoredAsset>('asset').find(
          // 匹配源目录本身、它的内部路径或包含它的父目录。
          a => {
            // 已移除的索引不再占用源目录。
            if (a.storageMode !== 'reference' || a.state === 'deleted') {return false;}
            const source = normalized(a.sourcePath), target = normalized(r.source);
            // 使用目录边界判断包含关系，避免同名前缀目录互相误匹配。
            return source === target || target.startsWith(source + path.sep) || source.startsWith(target + path.sep);
          })?.id || 0);
      case 'assetContainingPath':
        {
          const parts = r.relativePath.split('/');
          while (parts.length >= 2) {
            const id = this.assetPaths.get(this.assetPath(r.libraryId, parts.join('/'))),
              a = id ? this.asset(id) : undefined;
            if (a && a.storageMode !== 'reference' && (parts.length === r.relativePath.split('/').length || a.kind === 'directory')) {return a;}
            parts.pop();
          }
          return undefined;
        }
      case 'assetsUnderPath':
        return this.rows<StoredAsset>('asset').filter(a => a.libraryId === r.libraryId && a.state !== 'deleted' && normalized(a.relativePath).startsWith(normalized(r.relativePath) + '/')).length;
      case 'search':
        return this.search(r.query);
      case 'companies':
        return [...new Set(this.rows<StoredAsset>('asset').filter(a => a.state !== 'deleted' && a.company).map(a => a.company))].sort(compare);
      case 'indexedFile':
        return this.store.get<IndexedFile>('file', r.id);
      case 'indexedFiles':
        return this.indexedFiles(r.assetId, r.term, r.limit, r.offset, r.regex);
      case 'indexDirectory':
        {
          const a = this.store.get<StoredAsset>('asset', r.assetId);
          if (!a) {throw new Error('资产不存在');}
          const changes = this.fileChanges(a, r.entries, counters),
            updated = {
              ...a,
              size: r.entries.filter(e => e.kind === 'file').reduce((n, e) => n + e.sourceIdentity.size, 0),
              modifiedAt: r.modifiedAt
            };
          this.checkAsset(updated);
          changes.push({
            type: 'asset',
            id: a.id,
            data: updated
          });
          await this.persist(changes, counters);
          return this.asset(a.id);
        }
      case 'edit':
        {
          const a = this.store.get<StoredAsset>('asset', r.id);
          if (!a) {throw new Error('资产不存在');}
          // 历史名称记录只供搜索，不支持修改资料元信息。
          if (a.storageMode === 'record') {throw new Error('纯记录仅供搜索，不支持修改信息');}
          const updated = {
            ...a,
            ...metadata(r.metadata)
          };
          await this.persist([{
            type: 'asset',
            id: a.id,
            data: updated
          }]);
          return this.asset(a.id);
        }
      case 'state':
        {
          const a = this.store.get<StoredAsset>('asset', r.id);
          if (!a) {throw new Error('资产不存在');}
          const updated = {
            ...a,
            state: r.state
          };
          this.checkAsset(updated);
          await this.persist([{
            type: 'asset',
            id: a.id,
            data: updated
          }]);
          return;
        }
      case 'taskSave':
        await this.persist([this.taskChange(r.task)]);
        return;
      case 'taskBegin':
        {
          if (this.store.get('task', r.task.id)) {throw new Error('任务 ID 已存在');}
          // 原地扫描清单仅随最终提交写入索引，不再持久化搬运条目。
          await this.persist([this.taskChange(r.task)]);
          return;
        }
      case 'taskDetail':
        {
          const t = this.store.get<FileTask>('task', r.id);
          if (!t) {return undefined;}
          return {
            ...t,
            asset: {
              ...t.asset,
              kind: t.asset.kind || 'file'
            }
          };
        }
      case 'tasks':
        return this.rows<FileTask>('task').filter(t => !terminal.has(t.stage));
      case 'commit':
        {
          // 原地索引的完成状态与资料一起持久化，回包丢失后重复提交可直接返回。
          const persisted = this.store.get<FileTask>('task', r.task.id);
          if (r.task.asset.storageMode === 'reference' && persisted?.stage === 'done' && persisted.assetId) {return this.asset(persisted.assetId);}
          const task = r.task,
            id = task.assetId || ++counters.asset,
            a: StoredAsset = {
              ...task.asset,
              ...metadata(task.asset),
              id,
              kind: task.asset.kind || 'file'
            };
          this.checkAsset(a);
          if (task.assetId && this.store.get<StoredAsset>('asset', id)?.libraryId !== task.libraryId) {throw new Error('资产不存在');}
          const collision = this.assetPaths.get(this.assetPath(a.libraryId, a.relativePath));
          if (a.state !== 'deleted' && collision && collision !== id) {throw new Error('目标路径已有资产，禁止覆盖');}
          const changes: RecordChange[] = [{
            type: 'asset',
            id,
            data: a
          }, this.taskChange({
            ...task,
            assetId: id,
            stage: a.storageMode === 'reference' ? 'done' : 'committed'
          })];
          // 原地导入直接提交扫描清单；改名和换分类保留原内部索引及其 ID。
          if (a.kind === 'directory' && task.kind === 'import') {changes.push(...this.fileChanges(a, task.entries || [], counters));}
          // 资料、内部文件和任务完成状态在同一个事务中提交。
          await this.persist(changes, counters);
          return this.asset(id);
        }
      case 'legacy':
        {
          const rows = this.rows<LegacyRecord>('legacy').filter(a => (a.fileName + '\n' + a.filePath).toLowerCase().includes(r.term.toLowerCase())).sort((a, b) => b.id - a.id);
          return {
            rows: rows.slice(r.offset, r.offset + Math.min(200, r.limit)),
            total: rows.length
          };
        }
      case 'info':
        return {
          ready: true,
          dataPath: this.store.dataPath,
          totalRecords: this.rows<StoredAsset>('asset').filter(a => a.state !== 'deleted').length,
          legacyRecords: this.store.records.get('legacy')!.size
        } satisfies StorageInfo;
    }
  }
}
