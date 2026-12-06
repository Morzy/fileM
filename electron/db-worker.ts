import Database from 'better-sqlite3';
import { parentPort, workerData } from 'node:worker_threads';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { Asset, AssetInput, FileTask, StorageRequest, StorageResponse, SearchQuery, DirectoryEntry, SearchHit, IndexedFile } from './storage-types';
import { filename, metadata } from './validation';
const port = parentPort!;
const dbPath: string = workerData.dbPath;
let db: Database.Database;
const selection = 'SELECT a.*, l.name AS libraryName, l.root, c.name AS categoryName FROM assets a JOIN libraries l ON l.id=a.libraryId JOIN categories c ON c.id=a.categoryId ';
function asset(row: unknown): Asset | undefined {
  if (!row) return undefined;
  const r = row as Asset & {
    tags: string;
    extra: string;
  };
  return {
    ...r,
    tags: JSON.parse(r.tags),
    extra: JSON.parse(r.extra)
  };
}
function searchText(a: AssetInput): string {
  const library = db.prepare('SELECT root FROM libraries WHERE id=?').get(a.libraryId) as {
    root: string;
  } | undefined;
  const fullPath = library ? path.join(library.root, ...a.relativePath.split('/')) : a.relativePath;
  return [a.fileName, a.relativePath, fullPath, a.title, a.company, ...a.tags, a.description, a.rawText, JSON.stringify(a.extra)].join('\n').toLowerCase();
}
function key(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}
function index(id: number): void {
  db.prepare('DELETE FROM asset_search WHERE rowid=?').run(id);
  const row = db.prepare('SELECT searchText FROM assets WHERE id=?').get(id) as {
    searchText: string;
  } | undefined;
  if (row) db.prepare('INSERT INTO asset_search(rowid, text) VALUES (?,?)').run(id, row.searchText);
}
function saveTask(task: FileTask): void {
  db.prepare('INSERT INTO file_tasks(id, stage, payload) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET stage=excluded.stage,payload=excluded.payload').run(task.id, task.stage, JSON.stringify({
    ...task,
    entries: undefined
  }));
}
function fileCondition(term: string, params: Record<string, unknown>): string {
  params.term = term;
  let condition = 'instr(f.searchText,@term)>0';
  if (Array.from(term).length >= 3 && !term.includes('\0')) {
    params.match = '"' + term.replace(/"/g, '""') + '"';
    condition += ' AND f.id IN (SELECT rowid FROM asset_file_search WHERE asset_file_search MATCH @match)';
  }
  return condition;
}
function indexedFiles(assetId: number, term: string, limit: number, offset: number): unknown {
  const params: Record<string, unknown> = {
    assetId,
    limit: Math.min(200, Math.max(1, limit)),
    offset: Math.max(0, offset)
  };
  const where = ' WHERE f.assetId=@assetId' + (term ? ' AND ' + fileCondition(term.toLowerCase(), params) : '');
  return db.transaction(() => ({
    rows: db.prepare('SELECT f.id,f.assetId,f.relativePath,f.fileName,f.size,f.modifiedAt FROM asset_files f' + where + ' ORDER BY f.fileName,f.relativePath,f.id LIMIT @limit OFFSET @offset').all(params),
    total: (db.prepare('SELECT count(*) AS n FROM asset_files f' + where).get(params) as {
      n: number;
    }).n
  }))();
}
function replaceFileIndex(assetId: number, entries: DirectoryEntry[]): void {
  const a = asset(db.prepare(selection + ' WHERE a.id=?').get(assetId));
  if (!a || a.kind !== 'directory') throw new Error('只能为文件夹建立内部文件索引');
  const files = entries.filter(e => e.kind === 'file'),
    remaining = new Set<string>();
  for (const e of files) {
    const parts = e.relativePath.split('/');
    if (path.isAbsolute(e.relativePath) || parts.some(p => !p || p === '.' || p === '..' || p.includes('\0'))) throw new Error('无效的内部文件路径');
    if (remaining.has(e.relativePath)) throw new Error('内部文件路径重复');
    remaining.add(e.relativePath);
  }
  const removeSearch = db.prepare('DELETE FROM asset_file_search WHERE rowid=?');
  const removeFile = db.prepare('DELETE FROM asset_files WHERE id=?');
  for (const row of db.prepare('SELECT id,relativePath FROM asset_files WHERE assetId=?').all(assetId) as {
    id: number;
    relativePath: string;
  }[]) {
    if (!remaining.has(row.relativePath)) {
      removeSearch.run(row.id);
      removeFile.run(row.id);
    }
  }
  const upsert = db.prepare('INSERT INTO asset_files(assetId,relativePath,fileName,size,modifiedAt,searchText) VALUES (@assetId,@relativePath,@fileName,@size,@modifiedAt,@searchText) ON CONFLICT(assetId,relativePath) DO UPDATE SET fileName=excluded.fileName,size=excluded.size,modifiedAt=excluded.modifiedAt,searchText=excluded.searchText RETURNING id');
  const insertSearch = db.prepare('INSERT INTO asset_file_search(rowid,text) VALUES (?,?)');
  for (const e of files) {
    const fileName = e.relativePath.split('/').at(-1)!;
    const fullPath = path.join(a.root, ...a.relativePath.split('/'), ...e.relativePath.split('/'));
    const text = [fileName, e.relativePath, fullPath].join('\n').toLowerCase();
    const row = upsert.get({
      assetId,
      relativePath: e.relativePath,
      fileName,
      size: e.sourceIdentity.size,
      modifiedAt: new Date(e.sourceIdentity.mtimeMs).toISOString(),
      searchText: text
    }) as {
      id: number;
    };
    removeSearch.run(row.id);
    insertSearch.run(row.id, text);
  }
}
function search(q: SearchQuery): unknown {
  const term = (q.term || '').trim().toLowerCase();
  const params: Record<string, unknown> = {
    limit: Math.max(1, Math.min(200, Math.trunc(q.limit || 50))),
    offset: Math.max(0, Math.trunc(q.offset || 0))
  };
  const where = [q.includeDeleted ? '1=1' : "a.state!='deleted'"];
  let children = '';
  if (term) {
    children = fileCondition(term, params);
    let parent = 'instr(a.searchText,@term)>0';
    if (params.match) parent += ' AND a.id IN (SELECT rowid FROM asset_search WHERE asset_search MATCH @match)';
    where.push('((' + parent + ') OR a.id IN (SELECT f.assetId FROM asset_files f WHERE ' + children + '))');
  }
  if (q.libraryId) {
    where.push('a.libraryId=@libraryId');
    params.libraryId = q.libraryId;
  }
  if (q.category) {
    where.push('c.nameKey=@category');
    params.category = q.category.toLowerCase();
  }
  if (q.company) {
    where.push('a.company=@company');
    params.company = q.company;
  }
  const condition = ' WHERE ' + where.join(' AND ');
  return db.transaction(() => {
    const rows = db.prepare(selection + condition + ' ORDER BY a.importedAt DESC,a.id DESC LIMIT @limit OFFSET @offset').all(params).map(asset) as SearchHit[];
    const ids = rows.filter(a => a.kind === 'directory').map(a => a.id);
    if (term && ids.length) {
      // Group results by managed folder; bound previews keep response sizes small.
      const matches = db.prepare('SELECT * FROM (SELECT f.id,f.assetId,f.relativePath,f.fileName,f.size,f.modifiedAt,count(*) OVER (PARTITION BY f.assetId) AS matchCount,row_number() OVER (PARTITION BY f.assetId ORDER BY f.fileName,f.relativePath,f.id) AS rank FROM asset_files f WHERE f.assetId IN (' + ids.join(',') + ') AND ' + children + ') WHERE rank<=5 ORDER BY assetId,rank').all(params) as (IndexedFile & {
        matchCount: number;
        rank: number;
      })[];
      const byAsset = new Map<number, IndexedFile[]>(),
        counts = new Map<number, number>();
      for (const match of matches) {
        const {
          matchCount,
          rank,
          ...file
        } = match;
        const list = byAsset.get(file.assetId) || [];
        list.push(file);
        byAsset.set(file.assetId, list);
        counts.set(file.assetId, matchCount);
      }
      for (const a of rows) if (a.kind === 'directory') {
        a.matchedFiles = byAsset.get(a.id) || [];
        a.matchedFileCount = counts.get(a.id) || 0;
      }
    }
    return {
      rows,
      total: (db.prepare('SELECT count(*) AS n FROM assets a JOIN categories c ON c.id=a.categoryId' + condition).get(params) as {
        n: number;
      }).n
    };
  })();
}
async function initialize(): Promise<void> {
  mkdirSync(path.dirname(dbPath), {
    recursive: true
  });
  const existed = existsSync(dbPath);
  db = new Database(dbPath);
  db.pragma('foreign_keys=ON');
  const version = db.pragma('user_version', {
    simple: true
  }) as number;
  if (version > 4) throw new Error('数据由更新版本的 FileM 创建，请升级应用');
  if (version < 2 && existed) await db.backup(dbPath + '.pre-library-' + Date.now() + '.bak');
  if (version === 2 && existed) await db.backup(dbPath + '.pre-folder-' + Date.now() + '.bak');
  if (version === 3 && existed) await db.backup(dbPath + '.pre-content-index-' + Date.now() + '.bak');
  db.pragma('journal_mode=WAL');
  db.pragma('synchronous=FULL');
  if (version < 2) db.transaction(() => {
    db.exec(['CREATE TABLE IF NOT EXISTS file_records (id INTEGER PRIMARY KEY,file_path TEXT NOT NULL UNIQUE,file_name TEXT NOT NULL,type TEXT NOT NULL,scanned_at TEXT NOT NULL);', 'CREATE TABLE libraries(id INTEGER PRIMARY KEY,name TEXT NOT NULL,root TEXT NOT NULL UNIQUE,createdAt TEXT NOT NULL);', 'CREATE TABLE categories(id INTEGER PRIMARY KEY,libraryId INTEGER NOT NULL REFERENCES libraries(id),name TEXT NOT NULL,nameKey TEXT NOT NULL,UNIQUE(libraryId,nameKey),UNIQUE(id,libraryId));', "CREATE TABLE assets(id INTEGER PRIMARY KEY,libraryId INTEGER NOT NULL REFERENCES libraries(id),categoryId INTEGER NOT NULL,relativePath TEXT NOT NULL,pathKey TEXT NOT NULL,fileName TEXT NOT NULL,originalName TEXT NOT NULL,sourcePath TEXT NOT NULL,size INTEGER NOT NULL,importedAt TEXT NOT NULL,modifiedAt TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','pending-cleanup','missing','deleted')),title TEXT NOT NULL,company TEXT NOT NULL,password TEXT NOT NULL,tags TEXT NOT NULL,description TEXT NOT NULL,rawText TEXT NOT NULL,extra TEXT NOT NULL,searchText TEXT NOT NULL,FOREIGN KEY(categoryId,libraryId) REFERENCES categories(id,libraryId));", "CREATE UNIQUE INDEX asset_path ON assets(libraryId,pathKey) WHERE state!='deleted';", 'CREATE INDEX asset_recent ON assets(importedAt DESC,id DESC);', 'CREATE INDEX asset_library_recent ON assets(libraryId,importedAt DESC,id DESC);', 'CREATE INDEX asset_company ON assets(company,importedAt DESC,id DESC);', 'CREATE INDEX asset_category ON assets(categoryId,importedAt DESC,id DESC);', "CREATE VIRTUAL TABLE asset_search USING fts5(text,tokenize='trigram');", 'CREATE TABLE file_tasks(id TEXT PRIMARY KEY,stage TEXT NOT NULL,payload TEXT NOT NULL);', 'PRAGMA user_version=2;'].join('\n'));
  })();
  if (version < 3) db.transaction(() => {
    db.exec("ALTER TABLE assets ADD COLUMN kind TEXT NOT NULL DEFAULT 'file' CHECK(kind IN ('file','directory')); CREATE TABLE task_entries(taskId TEXT NOT NULL REFERENCES file_tasks(id),relativePath TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(taskId,relativePath)); PRAGMA user_version=3;");
  })();
  if (version < 4) db.transaction(() => {
    db.exec("CREATE TABLE asset_files(id INTEGER PRIMARY KEY AUTOINCREMENT,assetId INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,relativePath TEXT NOT NULL,fileName TEXT NOT NULL,size INTEGER NOT NULL,modifiedAt TEXT NOT NULL,searchText TEXT NOT NULL,UNIQUE(assetId,relativePath)); CREATE VIRTUAL TABLE asset_file_search USING fts5(text,tokenize='trigram'); PRAGMA user_version=4;");
    // Existing folder manifests seed the index even when the library is offline.
    const latest = db.prepare("SELECT id FROM file_tasks WHERE json_extract(payload,'$.assetId')=? AND json_extract(payload,'$.kind')!='delete' AND stage IN ('done','committed','pending-cleanup') ORDER BY rowid DESC LIMIT 1");
    for (const row of db.prepare("SELECT id FROM assets WHERE kind='directory'").all() as {
      id: number;
    }[]) {
      const task = latest.get(row.id) as {
        id: string;
      } | undefined;
      if (task) replaceFileIndex(row.id, db.prepare('SELECT payload FROM task_entries WHERE taskId=?').all(task.id).map(r => JSON.parse((r as {
        payload: string;
      }).payload)));
    }
  })();
  const saveEntry = db.prepare('INSERT INTO task_entries(taskId,relativePath,payload) VALUES (?,?,?) ON CONFLICT(taskId,relativePath) DO UPDATE SET payload=excluded.payload');
  const beginTask = db.transaction((task: FileTask) => {
    if (db.prepare('SELECT id FROM file_tasks WHERE id=?').get(task.id)) throw new Error('任务 ID 已存在');
    saveTask(task);
    for (const entry of task.entries || []) saveEntry.run(task.id, entry.relativePath, JSON.stringify(entry));
  });
  const createLibrary = db.transaction((root: string, name: string) => {
    const id = Number(db.prepare('INSERT INTO libraries(name,root,createdAt) VALUES (?,?,?)').run(name, root, new Date().toISOString()).lastInsertRowid);
    for (const label of ['视频', '漫画', '游戏', '文档', '其他']) db.prepare('INSERT INTO categories(libraryId,name,nameKey) VALUES (?,?,?)').run(id, label, label);
    return db.prepare('SELECT * FROM libraries WHERE id=?').get(id);
  });
  const commit = db.transaction((task: FileTask) => {
    const a = {
      ...task.asset,
      kind: task.asset.kind || 'file'
    };
    metadata(a);
    const fields = ['kind', 'libraryId', 'categoryId', 'relativePath', 'fileName', 'originalName', 'sourcePath', 'size', 'importedAt', 'modifiedAt', 'state', 'title', 'company', 'password', 'description', 'rawText'];
    const values = {
      ...a,
      tags: JSON.stringify(a.tags),
      extra: JSON.stringify(a.extra),
      pathKey: key(a.relativePath),
      searchText: searchText(a)
    };
    const all = [...fields, 'tags', 'extra', 'pathKey', 'searchText'];
    let id = task.assetId;
    if (id) {
      if (!db.prepare('SELECT id FROM assets WHERE id=? AND libraryId=?').get(id, task.libraryId)) throw new Error('资产不存在');
      db.prepare('UPDATE assets SET ' + all.map(f => f + '=@' + f).join(',') + ' WHERE id=@id').run({
        ...values,
        id
      });
    } else {
      id = Number(db.prepare('INSERT INTO assets(' + all.join(',') + ') VALUES (' + all.map(f => '@' + f).join(',') + ')').run(values).lastInsertRowid);
    }
    index(id);
    if (a.kind === 'directory' && task.kind !== 'delete') replaceFileIndex(id, db.prepare('SELECT payload FROM task_entries WHERE taskId=?').all(task.id).map(r => JSON.parse((r as {
      payload: string;
    }).payload)));
    task.assetId = id;
    task.stage = 'committed';
    saveTask(task);
    return asset(db.prepare(selection + ' WHERE a.id=?').get(id));
  });
  port.on('message', (r: StorageRequest) => {
    try {
      let result: unknown;
      switch (r.operation) {
        case 'libraries':
          result = db.prepare('SELECT * FROM libraries ORDER BY id').all();
          break;
        case 'createLibrary':
          result = createLibrary(r.root, r.name);
          break;
        case 'categories':
          result = db.prepare('SELECT id,libraryId,name FROM categories' + (r.libraryId ? ' WHERE libraryId=?' : '') + ' ORDER BY id').all(...(r.libraryId ? [r.libraryId] : []));
          break;
        case 'addCategory':
          {
            const name = filename(r.name);
            const id = Number(db.prepare('INSERT INTO categories(libraryId,name,nameKey) VALUES (?,?,?)').run(r.libraryId, name, name.toLowerCase()).lastInsertRowid);
            result = db.prepare('SELECT id,libraryId,name FROM categories WHERE id=?').get(id);
            break;
          }
        case 'asset':
          result = asset(db.prepare(selection + ' WHERE a.id=?').get(r.id));
          break;
        case 'assetByPath':
          result = asset(db.prepare(selection + " WHERE a.libraryId=? AND a.pathKey=? AND a.state!='deleted'").get(r.libraryId, key(r.relativePath)));
          break;
        case 'assetContainingPath':
          result = asset(db.prepare(selection + " WHERE a.libraryId=? AND a.state!='deleted' AND (a.pathKey=? OR (a.kind='directory' AND instr(?,a.pathKey || '/')=1)) ORDER BY length(a.pathKey) DESC LIMIT 1").get(r.libraryId, key(r.relativePath), key(r.relativePath)));
          break;
        case 'assetsUnderPath':
          result = (db.prepare("SELECT count(*) AS n FROM assets WHERE libraryId=? AND state!='deleted' AND instr(pathKey,?)=1").get(r.libraryId, key(r.relativePath) + '/') as {
            n: number;
          }).n;
          break;
        case 'search':
          result = search(r.query);
          break;
        case 'indexedFile':
          result = db.prepare('SELECT id,assetId,relativePath,fileName,size,modifiedAt FROM asset_files WHERE id=?').get(r.id);
          break;
        case 'indexedFiles':
          result = indexedFiles(r.assetId, r.term, r.limit, r.offset);
          break;
        case 'indexDirectory':
          result = db.transaction(() => {
            replaceFileIndex(r.assetId, r.entries);
            db.prepare('UPDATE assets SET size=?,modifiedAt=? WHERE id=?').run(r.entries.filter(e => e.kind === 'file').reduce((sum, e) => sum + e.sourceIdentity.size, 0), r.modifiedAt, r.assetId);
            return asset(db.prepare(selection + ' WHERE a.id=?').get(r.assetId));
          })();
          break;
        case 'companies':
          result = db.prepare("SELECT DISTINCT company FROM assets WHERE company!='' AND state!='deleted' ORDER BY company").all().map(r => (r as {
            company: string;
          }).company);
          break;
        case 'edit':
          result = db.transaction(() => {
            const a = asset(db.prepare(selection + ' WHERE a.id=?').get(r.id));
            if (!a) throw new Error('资产不存在');
            const m = metadata(r.metadata);
            db.prepare('UPDATE assets SET title=@title,company=@company,password=@password,tags=@tags,description=@description,rawText=@rawText,extra=@extra,searchText=@searchText WHERE id=@id').run({
              ...m,
              tags: JSON.stringify(m.tags),
              extra: JSON.stringify(m.extra),
              searchText: searchText({
                ...a,
                ...m
              }),
              id: r.id
            });
            index(r.id);
            return asset(db.prepare(selection + ' WHERE a.id=?').get(r.id));
          })();
          break;
        case 'state':
          db.prepare('UPDATE assets SET state=? WHERE id=?').run(r.state, r.id);
          break;
        case 'taskSave':
          saveTask(r.task);
          break;
        case 'taskBegin':
          beginTask(r.task);
          break;
        case 'taskEntrySave':
          saveEntry.run(r.taskId, r.entry.relativePath, JSON.stringify(r.entry));
          break;
        case 'taskDetail':
          {
            const row = db.prepare('SELECT payload FROM file_tasks WHERE id=?').get(r.id) as {
              payload: string;
            } | undefined;
            if (row) {
              const task: FileTask = JSON.parse(row.payload);
              task.asset.kind ||= 'file';
              if (task.asset.kind === 'directory' && task.kind !== 'delete') task.entries = db.prepare('SELECT payload FROM task_entries WHERE taskId=? ORDER BY relativePath').all(r.id).map(r => JSON.parse((r as {
                payload: string;
              }).payload) as DirectoryEntry);
              result = task;
            }
            break;
          }
        case 'tasks':
          result = db.prepare("SELECT payload FROM file_tasks WHERE stage NOT IN ('done','cancelled','failed') ORDER BY rowid").all().map(r => JSON.parse((r as {
            payload: string;
          }).payload));
          break;
        case 'commit':
          result = commit(r.task);
          break;
        case 'legacy':
          {
            const term = r.term.toLowerCase();
            const where = ' WHERE instr(lower(file_name),@term)>0 OR instr(lower(file_path),@term)>0';
            const params = {
              term,
              limit: Math.min(200, Math.max(1, r.limit)),
              offset: Math.max(0, r.offset)
            };
            result = {
              rows: db.prepare('SELECT id,file_path AS filePath,file_name AS fileName,type,scanned_at AS scannedAt FROM file_records' + where + ' ORDER BY id DESC LIMIT @limit OFFSET @offset').all(params),
              total: (db.prepare('SELECT count(*) AS n FROM file_records' + where).get(params) as {
                n: number;
              }).n
            };
            break;
          }
        case 'info':
          result = {
            ready: true,
            dbPath,
            totalRecords: (db.prepare("SELECT count(*) AS n FROM assets WHERE state!='deleted'").get() as {
              n: number;
            }).n,
            legacyRecords: (db.prepare('SELECT count(*) AS n FROM file_records').get() as {
              n: number;
            }).n
          };
          break;
        case 'close':
          db.close();
          break;
      }
      port.postMessage({
        id: r.requestId,
        result
      } satisfies StorageResponse);
      if (r.operation === 'close') port.close();
    } catch (error) {
      port.postMessage({
        id: r.requestId,
        error: (error as Error).message
      });
    }
  });
  port.postMessage({
    id: 0,
    result: true
  });
}
void initialize().catch(error => {
  db?.close();
  port.postMessage({
    id: 0,
    error: '无法打开本地资料库索引 ' + dbPath + '：' + error.message
  });
});
