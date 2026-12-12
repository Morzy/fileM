import { promises as fs, createReadStream, type Stats } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { object } from './validation';
export const recordTypes = ['library', 'category', 'asset', 'file', 'task', 'legacy'] as const;
export type RecordType = typeof recordTypes[number];
export interface RecordChange {
  type: RecordType;
  id: number | string;
  data?: unknown;
  delete?: boolean;
}
export type Counters = Record<'library' | 'category' | 'asset' | 'file' | 'legacy', number>;
interface Header {
  type: 'header';
  version: 1;
  sequence: number;
  counters: Counters;
}
interface Transaction {
  sequence: number;
  counters: Counters;
  changes: RecordChange[];
  checksum: string;
}
const initialCounters = (): Counters => ({
  library: 0,
  category: 0,
  asset: 0,
  file: 0,
  legacy: 0
});

function validCounters(value: unknown): value is Counters {
  return object(value) && Object.keys(initialCounters()).every(k => Number.isSafeInteger(value[k]) && Number(value[k]) >= 0);
}

// 校验支持的资料和任务记录类型，任务使用字符串 ID，其余记录使用数值 ID。
function validateChange(value: unknown): asserts value is RecordChange {
  // 拒绝未知记录类型和无效数据，避免损坏持久化状态。
  if (!object(value) || !recordTypes.includes(value.type as RecordType) || !(typeof value.id === 'string' && value.id.length > 0 || Number.isSafeInteger(value.id) && Number(value.id) > 0) || value.delete !== true && !object(value.data)) {throw new Error('JSONL 记录格式错误');}
  // 任务 ID 为字符串，资料与索引记录 ID 为正整数。
  if ((value.type === 'task') !== (typeof value.id === 'string')) {throw new Error('JSONL 记录 ID 类型错误');}
}

function checksum(value: Omit<Transaction, 'checksum'>): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (e) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes((e as NodeJS.ErrnoException).code || '')) {throw e;}
  } finally {
    await handle?.close();
  }
}

async function lines(file: string, visit: (text: string, line: number) => void, allowFinalLine: boolean): Promise<{
  completeBytes: number;
  tailBytes: number;
}> {
  let pieces: Buffer[] = [],
    length = 0,
    offset = 0,
    completeBytes = 0,
    line = 0;
  const decode = (buffer: Buffer) => new TextDecoder('utf-8', {
    fatal: true
  }).decode(buffer).replace(/\r$/, '');
  for await (const raw of createReadStream(file)) {
    const chunk = raw as Buffer;
    let start = 0;
    while (true) {
      const end = chunk.indexOf(10, start);
      if (end < 0) {break;}
      const part = chunk.subarray(start, end);
      pieces.push(part);
      length += part.length;
      visit(decode(Buffer.concat(pieces, length)), ++line);
      pieces = [];
      length = 0;
      start = end + 1;
      completeBytes = offset + start;
    }
    const tail = chunk.subarray(start);
    if (tail.length) {
      pieces.push(tail);
      length += tail.length;
    }
    offset += chunk.length;
  }
  if (length && allowFinalLine) {
    visit(decode(Buffer.concat(pieces, length)), ++line);
    completeBytes = offset;
    length = 0;
  }
  return {
    completeBytes,
    tailBytes: length
  };
}

export class JsonlStore {
  readonly records = new Map<RecordType, Map<string, unknown>>(recordTypes.map(t => [t, new Map()]));
  counters = initialCounters();
  sequence = 0;
  // 事务日志 journal.jsonl 的路径，保存增量变更，供启动时恢复快照之后的数据。
  readonly journalPath: string;
  // 数据目录中 .storage.lock 的路径，用于防止多个 FileM 实例同时使用同一份存储。
  private lockPath: string;
  // 当前存储实例的唯一标识，写入锁文件，并在释放锁时确认锁仍属于本实例。
  private owner = randomUUID();
  // 获取锁时记录的文件信息，通过设备号和 inode 确认锁文件未被替换，避免误删其他实例的锁。
  private lockIdentity?: Stats;
  // 已打开的事务日志文件句柄，用于追加事务、同步到磁盘和清空日志；未初始化或关闭后为空。
  private journal?: Awaited<ReturnType<typeof fs.open>>;
  // 串行操作队列的尾部 Promise，让事务提交和快照压缩依次执行，并供关闭存储时等待。
  private pending: Promise<void> = Promise.resolve();
  // 日志写入或同步失败后的错误信息；非空时阻止后续提交和压缩，等待重启恢复。
  private failure = '';
  // 标记存储是否已关闭，防止关闭后再次初始化、提交事务或压缩快照。
  private closed = false;

  constructor(readonly dataPath: string) {
    this.journalPath = path.join(path.dirname(dataPath), 'journal.jsonl');
    this.lockPath = path.join(path.dirname(dataPath), '.storage.lock');
  }

  assertHealthy(): void {
    if (this.failure) {throw new Error(this.failure);}
    if (this.closed || !this.journal) {throw new Error('JSONL 存储未就绪');}
  }

  get<T>(type: RecordType, id: number | string): T | undefined {
    return this.records.get(type)!.get(String(id)) as T | undefined;
  }

  values<T>(type: RecordType): T[] {
    return Array.from(this.records.get(type)!.values()) as T[];
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private async acquireLock(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const handle = await fs.open(this.lockPath, 'wx', 0o600);
        try {
          this.lockIdentity = await handle.stat();
          await handle.writeFile(JSON.stringify({
            pid: process.pid,
            owner: this.owner
          }));
          await handle.sync();
        } finally {
          await handle.close();
        }
        return;
      } catch (e) {
        if (this.lockIdentity) {
          const identity = this.lockIdentity;
          this.lockIdentity = undefined;
          const current = await fs.lstat(this.lockPath).catch(() => undefined);
          if (current && identity.dev === current.dev && identity.ino === current.ino) {await fs.unlink(this.lockPath).catch(() => {});}
        }
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {throw e;}
        const before = await fs.lstat(this.lockPath),
          text = await fs.readFile(this.lockPath, 'utf8');
        let lock: unknown;
        try {
          lock = JSON.parse(text);
        } catch {
          throw new Error('存储锁文件损坏，请退出所有 FileM 实例后检查 .storage.lock');
        }
        if (!object(lock) || !Number.isSafeInteger(lock.pid) || Number(lock.pid) <= 0 || typeof lock.owner !== 'string') {throw new Error('存储锁格式错误');}
        let alive = true;
        try {
          process.kill(Number(lock.pid), 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') {alive = false;}
        }
        if (alive) {throw new Error('此 JSONL 数据目录已被另一个 FileM 实例使用');}
        const after = await fs.lstat(this.lockPath);
        if (before.dev !== after.dev || before.ino !== after.ino || (await fs.readFile(this.lockPath, 'utf8')) !== text) {continue;}
        await fs.unlink(this.lockPath); // Only a verified dead owner's lock may be removed.
      }
    }
    throw new Error('无法取得 JSONL 存储锁');
  }

  private async releaseLock(): Promise<void> {
    if (!this.lockIdentity) {return;}
    const identity = this.lockIdentity;
    this.lockIdentity = undefined;
    try {
      const current = await fs.lstat(this.lockPath),
        lock = JSON.parse(await fs.readFile(this.lockPath, 'utf8'));
      if (identity.dev === current.dev && identity.ino === current.ino && lock.owner === this.owner) {await fs.unlink(this.lockPath);}
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {throw e;}
    }
  }

  // 载入快照并重放事务日志，恢复完整记录后移除未完成的日志尾部。
  async load(): Promise<void> {
    // 初始化目录并取得独占锁，防止恢复期间有其他实例写入日志。
    if (this.journal || this.closed) {throw new Error('JSONL 存储已初始化或关闭');}
    await fs.mkdir(path.dirname(this.dataPath), {
      recursive: true
    });
    await this.acquireLock();
    try {
      // 检查已有快照，缺失时只有空日志才允许建立新的空存储。
      let exists = true;
      try {
        await fs.stat(this.dataPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {exists = false;}else {throw e;}
      }
      if (!exists) {
        const oldJournal = await fs.stat(this.journalPath).catch(e => {
          if (e.code === 'ENOENT') {return undefined;}
          throw e;
        });
        if (oldJournal?.size) {throw new Error('JSONL 快照缺失，保留现有日志，请检查数据目录');}
        await this.writeSnapshot();
      }
      let header: Header | undefined;
      // 逐行验证快照头及资料记录，拒绝损坏或重复的记录。
      await lines(this.dataPath, (text, line) => {
        if (!text.trim()) {return;}
        try {
          const row: unknown = JSON.parse(text);
          if (!header) {
            if (!object(row) || row.type !== 'header' || row.version !== 1 || !Number.isSafeInteger(row.sequence) || Number(row.sequence) < 0 || !validCounters(row.counters)) {throw new Error('快照版本或头记录无效');}
            header = row as unknown as Header;
            this.sequence = header.sequence;
            this.counters = {
              ...header.counters
            };
            return;
          }
          validateChange(row);
          if (row.delete) {throw new Error('快照不能包含删除操作');}
          if (this.records.get(row.type)!.has(String(row.id))) {throw new Error('快照存在重复记录 ID');}
          this.records.get(row.type)!.set(String(row.id), row.data);
        } catch (e) {
          throw new Error(this.dataPath + ' 第 ' + line + ' 行：' + (e as Error).message);
        }
      }, true);
      if (!header) {throw new Error('JSONL 快照为空或缺少头记录');}
      // 长期句柄只负责追加事务，截断日志使用另行打开的读写句柄。
      this.journal = await fs.open(this.journalPath, 'a+', 0o600);
      let journalSequence: number | undefined;
      // 验证事务校验和及序号，只重放快照之后已完整落盘的事务。
      const result = await lines(this.journalPath, (text, line) => {
        try {
          const tx: unknown = JSON.parse(text);
          if (!object(tx) || !Number.isSafeInteger(tx.sequence) || Number(tx.sequence) <= 0 || !validCounters(tx.counters) || !Array.isArray(tx.changes) || typeof tx.checksum !== 'string') {throw new Error('事务记录格式错误');}
          for (const change of tx.changes) {validateChange(change);}
          const body = {
            sequence: tx.sequence as number,
            counters: tx.counters,
            changes: tx.changes as RecordChange[]
          };
          if (checksum(body) !== tx.checksum) {throw new Error('事务校验失败');}
          if (journalSequence !== undefined && body.sequence !== journalSequence + 1) {throw new Error('事务序号不连续');}
          journalSequence = body.sequence;
          if (body.sequence <= this.sequence) {return;} // A snapshot may have been renamed before the journal was truncated.
          if (body.sequence !== this.sequence + 1) {throw new Error('快照与日志序号不连续');}
          if (Object.keys(this.counters).some(k => body.counters[k as keyof Counters] < this.counters[k as keyof Counters])) {throw new Error('事务 ID 计数器倒退');}
          this.apply(body.changes, body.counters, body.sequence);
        } catch (e) {
          throw new Error(this.journalPath + ' 第 ' + line + ' 行：' + (e as Error).message);
        }
      }, false);
      if (result.tailBytes) {
        // 保留已校验的完整事务，只清理崩溃留下的不完整尾部。
        await this.truncateJournal(result.completeBytes);
      }
    } catch (e) {
      // 恢复失败时关闭日志并释放本实例的锁，保留原数据供再次检查。
      await this.journal?.close();
      this.journal = undefined;
      await this.releaseLock();
      throw e;
    }
  }

  private apply(changes: RecordChange[], counters: Counters, sequence: number): void {
    for (const change of changes) {
      if (change.delete) {this.records.get(change.type)!.delete(String(change.id));}else {this.records.get(change.type)!.set(String(change.id), change.data);}
    }
    this.counters = {
      ...counters
    };
    this.sequence = sequence;
  }

  async commit(changes: RecordChange[], counters: Counters = this.counters): Promise<void> {
    return this.serialize(async () => {
      this.assertHealthy();
      if (!validCounters(counters) || Object.keys(this.counters).some(k => counters[k as keyof Counters] < this.counters[k as keyof Counters])) {throw new Error('JSONL ID 计数器无效');}
      const seen = new Set<string>();
      for (const change of changes) {
        validateChange(change);
        const key = change.type + ':' + change.id;
        if (seen.has(key)) {throw new Error('事务存在重复记录');}
        seen.add(key);
      }
      const body = {
        sequence: this.sequence + 1,
        counters: {
          ...counters
        },
        changes
      };
      const frame = JSON.stringify({
        ...body,
        checksum: checksum(body)
      }) + '\n';
      try {
        await this.journal!.appendFile(frame, 'utf8');
        await this.journal!.sync();
      } catch (e) {
        this.failure = 'JSONL 写入失败，停止存储操作并保留文件，请重启后恢复：' + (e as Error).message;
        throw new Error(this.failure);
      }
      this.apply(changes, counters, body.sequence);
    });
  }

  // 将当前资料、索引和任务记录写入快照，再原子替换旧快照。
  private async writeSnapshot(): Promise<void> {
    // 使用独占临时文件，完整写入前不影响现有快照。
    const temporary = this.dataPath + '.' + randomUUID() + '.tmp';
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        // 快照头保存当前序号和 ID 计数器，便于恢复增量日志。
        const header: Header = {
          type: 'header',
          version: 1,
          sequence: this.sequence,
          counters: this.counters
        };
        let buffer = JSON.stringify(header) + '\n';
        // 按类型逐条写入，缓冲区达到阈值时落盘以控制内存。
        for (const type of recordTypes) {for (const [id, data] of this.records.get(type)!) {
          buffer += JSON.stringify({
            type,
            id: type === 'task' ? id : Number(id),
            data
          }) + '\n';
          if (buffer.length >= 256 * 1024) {
            await handle.writeFile(buffer, 'utf8');
            buffer = '';
          }
        }}
        // 写入剩余记录并同步文件，保证快照内容完整。
        if (buffer) {await handle.writeFile(buffer, 'utf8');}
        await handle.sync();
      } finally {
        await handle.close();
      }
      // 关闭文件后原子替换快照，并同步目录变更。
      await fs.rename(temporary, this.dataPath);
      await syncDirectory(path.dirname(this.dataPath));
    } catch (e) {
      // 写入失败只清理临时文件，保留旧快照和日志以便重启。
      await fs.unlink(temporary).catch(() => {});
      throw e;
    }
  }

  // 使用可截断的读写句柄调整日志长度，兼容 Windows 的追加句柄权限限制。
  private async truncateJournal(length: number): Promise<void> {
    // r+ 不会在打开时清空日志，且具备 Windows ftruncate 所需的写入权限。
    const handle = await fs.open(this.journalPath, 'r+');
    try {
      // 截断完成后同步磁盘，确保重启时不会重放已整理或未完成的日志。
      await handle.truncate(length);
      await handle.sync();
    } finally {
      // 截断或同步失败也必须关闭临时句柄，避免占用日志文件。
      await handle.close();
    }
  }

  // 先持久化完整快照，再清空事务日志，失败时保留可恢复的数据。
  async compact(): Promise<void> {
    // 与事务提交串行执行，防止清空尚未写入快照的新事务。
    return this.serialize(
      // 按快照替换、日志截断的顺序完成一次整理。
      async () => {
        // 验证存储可写，完整快照落盘后才允许清理日志。
        this.assertHealthy();
        await this.writeSnapshot();
        // 不使用追加句柄截断，避免 Windows 返回 EPERM ftruncate。
        await this.truncateJournal(0);
      });
  }

  async close(compact = true): Promise<void> {
    await this.pending;
    try {
      if (compact && this.journal && !this.failure) {await this.compact();}
    } finally {
      this.closed = true;
      await this.journal?.close();
      this.journal = undefined;
      await this.releaseLock();
    }
  }
}
