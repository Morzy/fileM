const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomUUID, createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { Worker } = require('node:worker_threads')
const Database = require('better-sqlite3')
const runtime = process.env.FILEM_TEST_RUNTIME
const db = require(path.join(runtime,'db.js'))
const { LibraryService } = require(path.join(runtime,'library-service.js'))
const { emptyMetadata } = require(path.join(runtime,'storage-types.js'))
const { filename } = require(path.join(runtime,'validation.js'))
const { getDatabasePath,getWorkerPath } = require(path.join(runtime,'storage-path.js'))
const m = (company = 'A') => ({ ...emptyMetadata(),title:'资料标题',company,tags:['中文标签','tag'],rawText:'完整原文 100%_ ÄBC',extra:{ author:'作者',nested:{ year:2026 } } })
const idOf = s => ({ dev:s.dev,ino:s.ino,size:s.size,mtimeMs:s.mtimeMs })
async function exists(p) { try { await fs.stat(p); return true } catch (e) { if (e.code === 'ENOENT') return false; throw e } }
async function digest(p) { return createHash('sha256').update(await fs.readFile(p)).digest('hex') }
test('local library integration',async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'filem-library-'))
  const dbPath = path.join(directory,'应用目录','data','files.sqlite')
  await fs.mkdir(path.dirname(dbPath),{ recursive:true })
  const old = new Database(dbPath)
  old.exec("CREATE TABLE file_records(id INTEGER PRIMARY KEY,file_path TEXT UNIQUE NOT NULL,parent_dir TEXT NOT NULL,file_name TEXT NOT NULL,scan_root TEXT NOT NULL,scanned_at TEXT NOT NULL,type TEXT NOT NULL,search_name TEXT NOT NULL,search_path TEXT NOT NULL); PRAGMA user_version=1;")
  old.prepare('INSERT INTO file_records VALUES (1,?,?,?,?,?,?,?,?)').run('/旧资料/游戏.zip','/旧资料','游戏.zip','/旧资料','2026-01-01','game','游戏.zip','/旧资料/游戏.zip'); old.close()
  const trash = path.join(directory,'模拟回收站'); await fs.mkdir(trash)
  const service = new LibraryService(p => fs.rename(p,path.join(trash,randomUUID() + path.basename(p))))
  let l1,l2,asset1
  const source = async (name,contents = '完整视频内容') => { const p = path.join(directory,name); await fs.writeFile(p,contents); return p }
  const categories = id => db.request({ operation:'categories',libraryId:id })
  const cat = async (id,name) => (await categories(id)).find(c => c.name === name).id
  const search = query => db.request({ operation:'search',query })
  async function planned(name,stage = 'planned') {
    const src = await source('恢复源-' + name), target = path.join(l1.root,'其他',name)
    const s = idOf(await fs.stat(src))
    const a = { ...m(),libraryId:l1.id,categoryId:await cat(l1.id,'其他'),relativePath:'其他/' + name,fileName:name,originalName:name,sourcePath:src,size:s.size,importedAt:new Date().toISOString(),modifiedAt:new Date(s.mtimeMs).toISOString(),state:'active' }
    return { id:randomUUID(),kind:'import',libraryId:l1.id,source:src,target,sourceIdentity:s,stage,asset:a,createdAt:new Date().toISOString() }
  }
  try {
    await t.test('paths and Windows names',() => {
      assert.equal(getDatabasePath({ packaged:false,executablePath:'/electron',appPath:'/project' }),path.join('/project','data','files.sqlite'))
      assert.equal(getDatabasePath({ packaged:true,executablePath:'/install/FileM.exe',appPath:'/install/resources/app.asar' }),path.join('/install','data','files.sqlite'))
      assert.equal(getDatabasePath({ packaged:true,executablePath:'/temp/FileM.exe',appPath:'/temp',portableDirectory:'/portable' }),path.join('/portable','data','files.sqlite'))
      assert.equal(getWorkerPath(path.join('/resources','app.asar','out','main')),path.join('/resources','app.asar.unpacked','out','main','db-worker.js'))
      for (const name of ['CON','NUL.txt','COM1.zip','../escape','a/b','a\\b','bad?name','tail.','tail ','a\0b','a\nb']) assert.throws(() => filename(name),/Windows/)
      assert.equal(filename('资料 100%_ 文件.mp4'),'资料 100%_ 文件.mp4')
    })
    await t.test('migration backs up legacy records and preserves them read-only',async () => {
      await db.initialize(dbPath)
      const info = await db.getStorageInfo(); assert.equal(info.legacyRecords,1); assert.equal(info.totalRecords,0)
      const backup = (await fs.readdir(path.dirname(dbPath))).find(n => n.includes('.pre-library-'))
      assert.ok(backup)
      const saved = new Database(path.join(path.dirname(dbPath),backup),{ readonly:true }); assert.equal(saved.pragma('user_version',{ simple:true }),1); assert.equal(saved.prepare('SELECT count(*) AS n FROM file_records').get().n,1); saved.close()
      assert.equal((await db.request({ operation:'legacy',term:'游戏',limit:50,offset:0 })).total,1)
      assert.equal((await db.request({ operation:'legacy',term:'游戏',limit:50,offset:0 })).rows[0].filePath,'/旧资料/游戏.zip')
    })
    await t.test('new libraries require empty directories; registered libraries reopen',async () => {
      const root1 = path.join(directory,'资料库一'), root2 = path.join(directory,'资料库二'); await fs.mkdir(root1); await fs.mkdir(root2); await fs.writeFile(path.join(root1,'.DS_Store'),'')
      l1 = await service.createLibrary(root1,'库一'); l2 = await service.createLibrary(root2,'库二')
      assert.equal((await categories(l1.id)).length,5)
      assert.equal((await service.createLibrary(root1,'重复')).id,l1.id)
      const nonempty = path.join(directory,'非空'); await fs.mkdir(nonempty); await fs.writeFile(path.join(nonempty,'不能移动.txt'),'保留')
      await assert.rejects(service.createLibrary(nonempty,'非空'),/空目录/)
      await assert.rejects(service.createLibrary(path.join(root1,'文档'),'嵌套'),/嵌套/)
      await assert.rejects(service.addCategory(l1.id,'CON'),/Windows/)
      await service.addCategory(l1.id,'自定义'); await assert.rejects(service.addCategory(l1.id,'自定义'),/已存在/)
    })
    await t.test('extension defaults, ordinary files only, same-device import and duplicate detection',async () => {
      const src = await source('视频 100%_.mp4')
      const prepared = await service.prepare(l1.id,[src,src]); assert.equal(prepared.length,1); assert.equal(prepared[0].categoryId,await cat(l1.id,'视频'))
      const zip = await source('完整压缩包.zip'); assert.equal((await service.prepare(l1.id,[zip]))[0].categoryId,await cat(l1.id,'其他'))
      const doc = await source('文档.pdf'); assert.equal((await service.prepare(l1.id,[doc]))[0].categoryId,await cat(l1.id,'文档'))
      await assert.rejects(service.prepare(l1.id,[l1.root]),/根目录/)
      asset1 = await service.importFile(l1.id,src,prepared[0].categoryId,m())
      const actual = await service.pathForAsset(asset1.id)
      assert.equal(await fs.readFile(actual,'utf8'),'完整视频内容'); assert.equal(await exists(src),false)
      assert.equal(asset1.fileName,'视频 100%_.mp4'); assert.equal(asset1.title,'资料标题')
      assert.equal((await service.prepare(l2.id,[actual]))[0].existing.id,asset1.id)
      assert.equal((await service.importFile(l2.id,actual,await cat(l2.id,'其他'),m())).id,asset1.id)
    })
    await t.test('same-name collisions never overwrite; copy fallback validates contents',async () => {
      const categoryId = await cat(l1.id,'其他'), target = path.join(l1.root,'其他','同名.zip')
      await fs.writeFile(target,'原有文件')
      const src = await source('同名.zip','新压缩包内容')
      const originalLink = fs.link
      fs.link = async () => { const e = new Error('different device'); e.code = 'EXDEV'; throw e }
      try {
        const a = await service.importFile(l1.id,src,categoryId,m())
        assert.equal(a.fileName,'同名 (1).zip'); assert.equal(await fs.readFile(target,'utf8'),'原有文件'); assert.equal(await fs.readFile(await service.pathForAsset(a.id),'utf8'),'新压缩包内容'); assert.equal(await exists(src),false)
      } finally { fs.link = originalLink }
    })
    await t.test('cross-library search, exact company/category filters, Unicode and literal punctuation',async () => {
      await service.importFile(l2.id,await source('第二库视频.mp4'),await cat(l2.id,'视频'),m())
      assert.equal((await search({ company:'A',category:'视频' })).total,2)
      assert.equal((await search({ company:'A',category:'视频',libraryId:l1.id })).total,1)
      for (const term of ['作者','nested','中文标签','äbc','100%_','%','_','资料标题','完整原文']) assert.ok((await search({ term })).total > 0,term)
      assert.ok((await search({ term:'"' })).total > 0)
      for (const term of ['*','NOT','不存在的内容']) assert.equal((await search({ term })).total,0)
      await service.switchLibrary(l2.id)
      assert.ok((await service.pathForAsset(asset1.id)).startsWith(l1.root))
    })
    await t.test('metadata updates and index changes are transactional; invalid JSON is rejected',async () => {
      const a = await service.edit(asset1.id,{ ...m('B'),title:'更新后的标题',extra:{ changed:'扩展搜索内容' } })
      assert.equal(a.fileName,asset1.fileName); assert.equal((await search({ term:'扩展搜索内容' })).total,1)
      await assert.rejects(service.edit(a.id,{ ...m(),extra:[] }),/JSON 对象/)
      assert.equal((await service.asset(a.id)).company,'B')
      await service.edit(a.id,m())
      const task = await planned('事务失败.zip','ready'); await fs.link(task.source,task.target); task.targetIdentity = idOf(await fs.stat(task.target)); task.digest = await digest(task.target); task.asset.categoryId = await cat(l2.id,'其他'); await db.request({ operation:'taskSave',task })
      const before = (await db.getStorageInfo()).totalRecords
      await assert.rejects(db.request({ operation:'commit',task }),/FOREIGN KEY/)
      assert.equal((await db.getStorageInfo()).totalRecords,before); assert.equal((await db.request({ operation:'tasks' })).find(t => t.id === task.id).stage,'ready'); assert.ok(await exists(task.source))
      task.asset.categoryId = await cat(l1.id,'其他'); await db.request({ operation:'taskSave',task }); await service.recover(task.id)
    })
    await t.test('rename and recategorize move files and preserve metadata; trash failure never permanently deletes',async () => {
      const oldPath = await service.pathForAsset(asset1.id)
      const moved = await service.relocate(asset1.id,await cat(l1.id,'文档'),'新名字.mp4')
      assert.equal(moved.relativePath,'文档/新名字.mp4'); assert.equal(await exists(oldPath),false); assert.equal(moved.rawText,m().rawText)
      assert.equal((await search({ term:'新名字' })).rows[0].id,moved.id)
      const failing = new LibraryService(async () => { throw new Error('回收站不可用') })
      await assert.rejects(failing.delete(moved.id),/回收站不可用/); assert.ok(await exists(await service.pathForAsset(moved.id))); assert.equal((await service.asset(moved.id)).state,'active')
      await service.delete(moved.id); assert.equal((await service.asset(moved.id)).state,'deleted'); await assert.rejects(service.pathForAsset(moved.id),/回收站/)
      assert.equal((await search({ term:'新名字' })).total,0); assert.equal((await search({ term:'新名字',includeDeleted:true })).total,1)
    })
    await t.test('cancel during transfer keeps source and removes only the owned target; busy blocks switching',async () => {
      let cancelledService
      cancelledService = new LibraryService(async () => {},task => { if (task.stage === 'target-created') cancelledService.cancel(task.id) })
      const src = await source('取消.bin',Buffer.alloc(2*1024*1024,42))
      const transfer = cancelledService.importFile(l1.id,src,await cat(l1.id,'其他'),m())
      await assert.rejects(cancelledService.switchLibrary(l2.id),/切换/)
      await assert.rejects(transfer,/取消/)
      assert.ok(await exists(src)); assert.equal(await exists(path.join(l1.root,'其他','取消.bin')),false); assert.equal((await search({ term:'取消.bin' })).total,0)
    })
    await t.test('source cleanup failure retains committed target and recovers on retry',async () => {
      const src = await source('待清理.zip'), canonical = await fs.realpath(src), original = fs.unlink
      fs.unlink = async p => { if (p === canonical) throw new Error('源文件正被使用'); return original(p) }
      let a
      try { a = await service.importFile(l1.id,src,await cat(l1.id,'其他'),m()); assert.equal(a.state,'pending-cleanup'); assert.ok(await exists(src)); assert.ok(await exists(await service.pathForAsset(a.id))) }
      finally { fs.unlink = original }
      await service.recover(); assert.equal(await exists(src),false); assert.equal((await service.asset(a.id)).state,'active')
    })
    await t.test('startup recovers planned, incomplete copy, ready and committed stages; unknown targets are preserved',async () => {
      const plannedTask = await planned('恢复计划.zip'); await db.request({ operation:'taskSave',task:plannedTask })
      const partial = await planned('恢复部分.zip','target-created'); await fs.writeFile(partial.target,'半份'); partial.targetIdentity = idOf(await fs.stat(partial.target)); await db.request({ operation:'taskSave',task:partial })
      const ready = await planned('恢复就绪.zip','ready'); await fs.link(ready.source,ready.target); ready.targetIdentity=idOf(await fs.stat(ready.target)); ready.digest=await digest(ready.source); await db.request({ operation:'taskSave',task:ready })
      const committed = await planned('恢复已提交.zip','ready'); await fs.link(committed.source,committed.target); committed.targetIdentity=idOf(await fs.stat(committed.target)); committed.digest=await digest(committed.source); await db.request({ operation:'taskSave',task:committed }); await db.request({ operation:'commit',task:committed })
      const unknown = await planned('恢复未知.zip'); await fs.writeFile(unknown.target,'不可误删'); await db.request({ operation:'taskSave',task:unknown })
      const lostLink = await planned('恢复链接窗口.zip'); await fs.link(lostLink.source,lostLink.target); await db.request({ operation:'taskSave',task:lostLink })
      await db.close(); await db.initialize(dbPath); await service.recover()
      for (const task of [plannedTask,partial,ready,committed,lostLink]) { assert.equal(await exists(task.source),false); assert.equal(await fs.readFile(task.target,'utf8'),'完整视频内容') }
      assert.ok(await exists(unknown.source)); assert.equal(await fs.readFile(unknown.target,'utf8'),'不可误删'); assert.equal((await db.request({ operation:'tasks' })).find(t => t.id === unknown.id).stage,'needs-review')
    })
    await t.test('missing roots stay registered and searchable; symlink redirection is blocked',async () => {
      const a = (await search({ libraryId:l2.id })).rows[0]
      const movedRoot = l2.root + '-暂离'; await fs.rename(l2.root,movedRoot)
      assert.equal((await service.libraries()).find(l => l.id === l2.id).available,false); assert.ok((await search({ libraryId:l2.id })).total > 0); await assert.rejects(service.pathForAsset(a.id),/不可用/); assert.equal(await exists(l2.root),false)
      await fs.rename(movedRoot,l2.root)
      const p = await service.pathForAsset(a.id); await fs.unlink(p); await assert.rejects(service.pathForAsset(a.id),/不存在/); assert.equal((await service.asset(a.id)).state,'missing')
      if (process.platform !== 'win32') {
        const external = path.join(directory,'外部'); await fs.mkdir(external); await fs.writeFile(path.join(external,'跳转.zip'),'外部文件')
        const c = await service.addCategory(l1.id,'跳转'); await fs.rmdir(path.join(l1.root,'跳转')); await fs.symlink(external,path.join(l1.root,'跳转'))
        await assert.rejects(service.importFile(l1.id,await source('跳转.zip'),c.id,m()),/重定向/)
        assert.equal(await fs.readFile(path.join(external,'跳转.zip'),'utf8'),'外部文件')
      }
    })

    async function folder(name) {
      const root = path.join(directory,name);
      await fs.mkdir(path.join(root,'附件','空子目录'),{ recursive:true });
      await fs.writeFile(path.join(root,'只在内部的文件.pdf'),'合同内容');
      await fs.writeFile(path.join(root,'附件','产品说明.txt'),'产品内容');
      return await fs.realpath(root);
    }
    await t.test('directory assets preserve their tree and group internal file matches by folder',async () => {
      const src = await folder('A公司资料'), child = path.join(src,'附件','产品说明.txt');
      const prepared = await service.prepare(l1.id,[src,child]); assert.equal(prepared.length,1); assert.equal(prepared[0].kind,'directory'); assert.equal(prepared[0].size,Buffer.byteLength('合同内容产品内容'));
      const a = await service.importFile(l1.id,src,await cat(l1.id,'文档'),{ ...m('文件夹公司A'),title:'A公司文档资料' });
      assert.equal(a.kind,'directory'); assert.equal(a.relativePath,'文档/A公司资料'); assert.equal(await exists(src),false);
      const actual = await service.pathForAsset(a.id); assert.ok((await fs.stat(actual)).isDirectory()); assert.equal(await fs.readFile(path.join(actual,'附件','产品说明.txt'),'utf8'),'产品内容'); assert.ok((await fs.stat(path.join(actual,'附件','空子目录'))).isDirectory());
      assert.equal((await search({ company:'文件夹公司A' })).total,1); const childHit=await search({ term:'产品说明',company:'文件夹公司A' }); assert.equal(childHit.total,1); assert.equal(childHit.rows[0].id,a.id); assert.equal(childHit.rows[0].matchedFileCount,1); assert.equal(childHit.rows[0].matchedFiles[0].relativePath,'附件/产品说明.txt'); const childId=childHit.rows[0].matchedFiles[0].id; assert.equal(await service.pathForIndexedFile(childId),path.join(actual,'附件','产品说明.txt'));
      assert.equal((await service.prepare(l2.id,[actual]))[0].existing.id,a.id);
      assert.equal((await service.prepare(l2.id,[path.join(actual,'附件','产品说明.txt')]))[0].existing.id,a.id);
      const c = await cat(l1.id,'其他'), renamed = await service.relocate(a.id,c,'A公司完整文件夹'); assert.equal(renamed.kind,'directory'); assert.equal(renamed.relativePath,'其他/A公司完整文件夹'); assert.equal(await service.pathForIndexedFile(childId),path.join(l1.root,'其他','A公司完整文件夹','附件','产品说明.txt')); assert.equal(await exists(actual),false); assert.equal(await fs.readFile(path.join(await service.pathForAsset(a.id),'附件','产品说明.txt'),'utf8'),'产品内容');
      await service.switchLibrary(l2.id); assert.ok((await service.pathForAsset(a.id)).startsWith(l1.root));
      const failing = new LibraryService(async () => { throw new Error('文件夹回收站失败') }); await assert.rejects(failing.delete(a.id),/回收站失败/); assert.ok(await exists(await service.pathForAsset(a.id)));
      await service.delete(a.id); assert.equal((await service.asset(a.id)).state,'deleted'); assert.equal((await search({ company:'文件夹公司A' })).total,0); assert.equal((await search({ company:'文件夹公司A',includeDeleted:true })).total,1); assert.equal((await search({ term:'产品说明',company:'文件夹公司A' })).total,0); assert.equal((await search({ term:'产品说明',company:'文件夹公司A',includeDeleted:true })).total,1); await assert.rejects(service.pathForIndexedFile(childId),/回收站/);
    });
    await t.test('empty folders, same-name folders and copy fallback never merge existing contents',async () => {
      const src = await folder('同名文件夹.ext'), target = path.join(l1.root,'文档','同名文件夹.ext'); await fs.mkdir(target); await fs.writeFile(path.join(target,'不能覆盖.txt'),'原有内容');
      const original = fs.link; fs.link = async () => { const e = new Error('cross device'); e.code='EXDEV'; throw e; };
      try {
        const a = await service.importFile(l1.id,src,await cat(l1.id,'文档'),m()); assert.equal(a.fileName,'同名文件夹.ext (1)'); assert.equal(a.kind,'directory'); assert.equal(await fs.readFile(path.join(target,'不能覆盖.txt'),'utf8'),'原有内容'); assert.equal(await fs.readFile(path.join(await service.pathForAsset(a.id),'附件','产品说明.txt'),'utf8'),'产品内容'); assert.equal(await exists(src),false);
      } finally { fs.link = original; }
      const empty = path.join(directory,'空文件夹'); await fs.mkdir(empty); const a = await service.importFile(l2.id,empty,await cat(l2.id,'其他'),m()); assert.equal(a.size,0); assert.deepEqual(await fs.readdir(await service.pathForAsset(a.id)),[]); assert.equal(await exists(empty),false);
    });
    await t.test('folder cancellation preserves source and cleans only owned partial targets',async () => {
      let cancelledService; cancelledService = new LibraryService(async () => {},task => { if (task.stage==='target-created') cancelledService.cancel(task.id); });
      const src=await folder('取消文件夹'); await assert.rejects(cancelledService.importFile(l1.id,src,await cat(l1.id,'文档'),m()),/取消/); assert.ok(await exists(path.join(src,'附件','产品说明.txt'))); assert.equal(await exists(path.join(l1.root,'文档','取消文件夹')),false);
      const later = new LibraryService(async () => {}), original = fs.link, midSource=await folder('复制中取消文件夹');
      fs.link = async (from,to) => { await original(from,to); if (from.startsWith(midSource)) { const task=(await db.request({ operation:'tasks' })).find(t => t.source===midSource); later.cancel(task.id); } };
      try { await assert.rejects(later.importFile(l1.id,midSource,await cat(l1.id,'文档'),m()),/取消/); } finally { fs.link=original; }
      assert.ok(await exists(path.join(midSource,'只在内部的文件.pdf'))); assert.equal(await exists(path.join(l1.root,'文档','复制中取消文件夹')),false);
    });
    await t.test('folder commit failures roll back metadata and retain the original tree',async () => {
      const src=await folder('目录事务失败'), original=db.request;
      db.request=command => original(command.operation==='commit' && command.task.asset.kind==='directory' ? { ...command,task:{ ...command.task,asset:{ ...command.task.asset,categoryId:999999999 } } } : command);
      try { await assert.rejects(service.importFile(l1.id,src,await cat(l1.id,'文档'),m()),/FOREIGN KEY/); } finally { db.request=original; }
      assert.ok(await exists(path.join(src,'附件','产品说明.txt'))); assert.equal(await exists(path.join(l1.root,'文档','目录事务失败')),false); assert.equal((await search({ term:'目录事务失败' })).total,0);
    });
    await t.test('new source files after commit remain in pending-cleanup and are never recursively removed',async () => {
      const src=await folder('源目录待清理'), added=path.join(src,'后来新增.txt'), original=fs.unlink; let injected=false;
      fs.unlink=async p => { if (p.startsWith(src+path.sep) && !injected) { injected=true; await fs.writeFile(added,'必须保留'); } return original(p); };
      let a;
      try { a=await service.importFile(l1.id,src,await cat(l1.id,'文档'),m()); } finally { fs.unlink=original; }
      assert.equal(a.state,'pending-cleanup'); assert.equal(await fs.readFile(added,'utf8'),'必须保留'); assert.equal(await exists(path.join(await service.pathForAsset(a.id),'后来新增.txt')),false);
      await service.recover(); assert.equal(await fs.readFile(added,'utf8'),'必须保留'); assert.equal((await service.asset(a.id)).state,'pending-cleanup');
      await fs.unlink(added); await service.recover(); assert.equal(await exists(src),false); assert.equal((await service.asset(a.id)).state,'active');
    });
    await t.test('restart recovers folder manifests and commits their internal indexes',async () => {
      const { scanDirectoryAsset,DirectoryTransfer } = require(path.join(runtime,'directory-transfer.js'));
      async function taskFor(name) {
        const src=await folder('恢复源-'+name), sourceIdentity=idOf(await fs.stat(src)), entries=await scanDirectoryAsset(src);
        return { id:randomUUID(),kind:'import',libraryId:l1.id,source:src,target:path.join(l1.root,'文档',name),sourceIdentity,entries,stage:'planned',createdAt:new Date().toISOString(),asset:{ ...m(),kind:'directory',libraryId:l1.id,categoryId:await cat(l1.id,'文档'),relativePath:'文档/'+name,fileName:name,originalName:name,sourcePath:src,size:entries.filter(e => e.kind==='file').reduce((n,e) => n+e.sourceIdentity.size,0),importedAt:new Date().toISOString(),modifiedAt:new Date().toISOString(),state:'active' } };
      }
      const partial=await taskFor('恢复部分目录'); await db.request({ operation:'taskBegin',task:partial }); await fs.mkdir(partial.target); partial.targetIdentity=idOf(await fs.stat(partial.target)); partial.stage='target-created'; await db.request({ operation:'taskSave',task:partial }); const entry=partial.entries.find(e => e.kind==='file' && !e.relativePath.includes('/')); await fs.writeFile(path.join(partial.target,entry.relativePath),'未完成'); entry.targetIdentity=idOf(await fs.stat(path.join(partial.target,entry.relativePath))); await db.request({ operation:'taskEntrySave',taskId:partial.id,entry });
      const ready=await taskFor('恢复就绪目录'); await db.request({ operation:'taskBegin',task:ready }); const transfer=new DirectoryTransfer(async (task,stage) => { if(stage)task.stage=stage; await db.request({ operation:'taskSave',task }); },() => {},digest,async () => {}); await transfer.create(ready);
      const committed=await taskFor('恢复已提交目录'); await db.request({ operation:'taskBegin',task:committed }); await transfer.create(committed); await db.request({ operation:'commit',task:committed }); await fs.unlink(path.join(committed.source,'只在内部的文件.pdf'));
      await db.close(); await db.initialize(dbPath); await service.recover();
      for (const task of [partial,ready,committed]) { assert.equal(await exists(task.source),false); assert.equal(await fs.readFile(path.join(task.target,'附件','产品说明.txt'),'utf8'),'产品内容'); assert.equal((await search({ term:task.asset.fileName })).total,1); }
      const childHits=await search({ term:'只在内部的文件' }); assert.ok(childHits.rows.some(a => a.fileName==='恢复就绪目录')); assert.ok(childHits.rows.every(a => a.kind==='directory'));
    });
    await t.test('directory links and folders containing independently managed assets cannot be imported',async () => {
      await assert.rejects(service.prepare(l1.id,[path.join(l1.root,'文档')]),/单独纳管/);
      if (process.platform !== 'win32') { const src=await folder('含链接的文件夹'); await fs.symlink(path.join(directory,'不能移动.txt'),path.join(src,'链接')); await assert.rejects(service.prepare(l1.id,[src]),/符号链接/); assert.ok(await exists(src)); }
    });
    await t.test('v2 migration backs up existing file assets and preserves metadata as file kind',async () => {
      await db.close();
      const v2Path=path.join(directory,'v2.sqlite'), original=new Database(dbPath); await original.backup(v2Path); original.close();
      const legacy=new Database(v2Path);
      const before=legacy.prepare("SELECT id,title,company,relativePath FROM assets WHERE kind='file' LIMIT 1").get();
      legacy.exec("DELETE FROM asset_search WHERE rowid IN (SELECT id FROM assets WHERE kind='directory'); DELETE FROM assets WHERE kind='directory'; DROP TABLE task_entries; DROP TABLE asset_file_search; DROP TABLE asset_files; DELETE FROM file_tasks WHERE json_extract(payload,'$.asset.kind')='directory'; ALTER TABLE assets DROP COLUMN kind; PRAGMA user_version=2;"); legacy.close();
      await db.initialize(v2Path); const a=await service.asset(before.id); assert.equal(a.kind,'file'); assert.equal(a.title,before.title); assert.equal(a.company,before.company); assert.equal(a.relativePath,before.relativePath);
      const backup=(await fs.readdir(directory)).find(n => n.startsWith('v2.sqlite.pre-folder-')); assert.ok(backup); const saved=new Database(path.join(directory,backup),{ readonly:true }); assert.equal(saved.pragma('user_version',{ simple:true }),2); saved.close();
      await db.close(); await db.initialize(dbPath);
    });

    await t.test('nested filename search crosses libraries and inherits folder company and category filters',async () => {
      const src1=await folder('索引库一'),src2=await folder('索引库二');
      for (const root of [src1,src2]) { await fs.mkdir(path.join(root,'深层')); await fs.writeFile(path.join(root,'深层','ÄBC 100%_.txt'),'特殊文件'); }
      const a1=await service.importFile(l1.id,src1,await cat(l1.id,'文档'),{ ...m('内部索引公司'),title:'目录索引资料一' }),a2=await service.importFile(l2.id,src2,await cat(l2.id,'游戏'),{ ...m('内部索引公司'),title:'目录索引资料二' });
      const hits=await search({ term:'äbc',company:'内部索引公司' }); assert.equal(hits.total,2); assert.equal(new Set(hits.rows.map(a => a.id)).size,2); assert.ok(hits.rows.every(a => a.matchedFileCount===1 && a.matchedFiles[0].fileName==='ÄBC 100%_.txt'));
      assert.equal((await search({ term:'äbc',libraryId:l1.id })).rows[0].id,a1.id); assert.equal((await search({ term:'äbc',category:'游戏' })).rows[0].id,a2.id);
      for (const term of ['100%_','%','_','深层','深层/ÄBC','äbc']) assert.equal((await search({ term,company:'内部索引公司' })).total,2,term);
      await service.edit(a1.id,{ ...m('更新索引公司'),title:'目录信息更新' }); assert.equal((await search({ term:'äbc',company:'内部索引公司' })).total,1); assert.equal((await search({ term:'äbc',company:'更新索引公司' })).rows[0].id,a1.id);
    });
    await t.test('matching child files are bounded in folder previews and fully pageable with stable IDs',async () => {
      const root=path.join(directory,'分页索引文件夹'); await fs.mkdir(root); await fs.mkdir(path.join(root,'深层'));
      await Promise.all(Array.from({ length:65 },(_,i) => fs.writeFile(path.join(root,'深层','分页子文件-'+String(i).padStart(3,'0')+'.txt'),'page')));
      const a=await service.importFile(l1.id,root,await cat(l1.id,'文档'),m()); const hits=await search({ term:'分页子文件' }); assert.equal(hits.total,1); assert.equal(hits.rows[0].id,a.id); assert.equal(hits.rows[0].matchedFiles.length,5); assert.equal(hits.rows[0].matchedFileCount,65);
      const one=await db.request({ operation:'indexedFiles',assetId:a.id,term:'分页子文件',limit:50,offset:0 }),two=await db.request({ operation:'indexedFiles',assetId:a.id,term:'分页子文件',limit:50,offset:50 }); assert.equal(one.total,65); assert.equal(one.rows.length,50); assert.equal(two.rows.length,15); assert.equal(new Set([...one.rows,...two.rows].map(f => f.id)).size,65);
      const oldId=one.rows[0].id; await service.relocate(a.id,await cat(l1.id,'游戏'),'分页索引移动后'); assert.ok((await service.pathForIndexedFile(oldId)).startsWith(path.join(l1.root,'游戏','分页索引移动后'))); assert.equal((await search({ term:'分页子文件' })).rows[0].id,a.id);
    });
    await t.test('explicit reindex reflects native changes and preserves unchanged file IDs',async () => {
      const source=await folder('更新内部索引'),a=await service.importFile(l1.id,source,await cat(l1.id,'文档'),m()),root=await service.pathForAsset(a.id);
      const original=await db.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }),old=original.rows.find(f => f.fileName==='产品说明.txt'),unchanged=original.rows.find(f => f.fileName==='只在内部的文件.pdf');
      await fs.rename(path.join(root,'附件','产品说明.txt'),path.join(root,'附件','原生改名.txt')); await fs.writeFile(path.join(root,'新加唯一文件.txt'),'新增内容'); await service.refreshFolderIndex(a.id);
      const current=await db.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }); assert.equal(current.total,3); assert.equal(current.rows.find(f => f.fileName===unchanged.fileName).id,unchanged.id); assert.notEqual(current.rows.find(f => f.fileName==='原生改名.txt').id,old.id); await assert.rejects(service.pathForIndexedFile(old.id),/索引已更新/);
      const added=(await search({ term:'新加唯一文件' })).rows[0]; assert.equal(added.id,a.id); assert.equal(added.matchedFiles[0].relativePath,'新加唯一文件.txt'); assert.equal((await service.asset(a.id)).title,a.title);
      await fs.unlink(path.join(root,'新加唯一文件.txt')); await assert.rejects(service.pathForIndexedFile(added.matchedFiles[0].id),/移动或删除/); await service.refreshFolderIndex(a.id); assert.equal((await search({ term:'新加唯一文件' })).total,0);
    });
    await t.test('a failing content-index transaction retains existing rows and FTS matches',async () => {
      const a=(await search({ term:'原生改名' })).rows[0],root=await service.pathForAsset(a.id),{ scanDirectoryAsset }=require(path.join(runtime,'directory-transfer.js')),entries=(await scanDirectoryAsset(root)).filter(e => e.kind==='file');
      const before=await db.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }); const broken=entries.map((e,i) => i===0 ? { ...e,relativePath:'事务新词.txt' } : { ...e,sourceIdentity:{ ...e.sourceIdentity,mtimeMs:NaN } });
      await assert.rejects(db.request({ operation:'indexDirectory',assetId:a.id,entries:broken,modifiedAt:new Date().toISOString() }),/Invalid time/);
      assert.deepEqual(await db.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }),before); assert.equal((await search({ term:'事务新词' })).total,0); assert.equal((await search({ term:'原生改名' })).rows[0].id,a.id);
    });
    await t.test('indexed-file opening rejects redirected directories and keeps the last index if refresh fails',async () => {
      if (process.platform==='win32') return;
      const a=(await search({ term:'原生改名' })).rows[0],root=await service.pathForAsset(a.id),file=a.matchedFiles[0],external=path.join(directory,'索引外部'); await fs.mkdir(external); await fs.writeFile(path.join(external,'原生改名.txt'),'不能打开到外部');
      await fs.rename(path.join(root,'附件'),path.join(root,'旧附件')); await fs.symlink(external,path.join(root,'附件'));
      await assert.rejects(service.pathForIndexedFile(file.id),/重定向/); await assert.rejects(service.refreshFolderIndex(a.id),/符号链接/); assert.equal((await search({ term:'原生改名' })).rows[0].id,a.id); assert.equal(await fs.readFile(path.join(external,'原生改名.txt'),'utf8'),'不能打开到外部');
      await fs.unlink(path.join(root,'附件')); await fs.rename(path.join(root,'旧附件'),path.join(root,'附件'));
    });
    await t.test('v3 migration builds existing folder indexes from manifests while libraries are offline',async () => {
      await db.close(); const upgradePath=path.join(directory,'v3.sqlite'),original=new Database(dbPath); await original.backup(upgradePath); original.close();
      const old=new Database(upgradePath); const a=old.prepare("SELECT a.id,a.libraryId,a.fileName FROM assets a JOIN asset_files f ON f.assetId=a.id WHERE a.kind='directory' AND a.state='active' AND f.fileName='产品说明.txt' LIMIT 1").get(); assert.ok(a);
      old.exec('DROP TABLE asset_file_search; DROP TABLE asset_files; PRAGMA user_version=3;'); old.close();
      const root=a.libraryId===l1.id ? l1.root:l2.root; await fs.rename(root,root+'-离线升级');
      try { await db.initialize(upgradePath); const hits=await search({ term:'产品说明' }); assert.ok(hits.rows.some(r => r.id===a.id && r.matchedFiles.some(f => f.fileName==='产品说明.txt'))); assert.equal((await service.libraries()).find(l => l.id===a.libraryId).available,false); assert.ok((await fs.readdir(directory)).some(n => n.startsWith('v3.sqlite.pre-content-index-'))); }
      finally { await db.close(); await fs.rename(root+'-离线升级',root); await db.initialize(dbPath); }
    });
    await t.test('10,000 nested index entries stay grouped and leave the calling thread responsive',async () => {
      const root=path.join(directory,'内部索引性能目录'); await fs.mkdir(root); const a=await service.importFile(l1.id,root,await cat(l1.id,'文档'),m());
      const entries=Array.from({ length:10000 },(_,i) => ({ kind:'file',relativePath:'深层/内部性能-'+String(i).padStart(6,'0')+'.txt',sourceIdentity:{ dev:1,ino:i+1,size:1,mtimeMs:Date.now() } }));
      await db.request({ operation:'indexDirectory',assetId:a.id,entries,modifiedAt:new Date().toISOString() });
      let ticks=0; const timer=setInterval(() => ticks++,1),start=performance.now(); const hits=await search({ term:'内部性能' }); const page=await db.request({ operation:'indexedFiles',assetId:a.id,term:'内部性能',limit:50,offset:5000 }); clearInterval(timer);
      assert.equal(hits.total,1); assert.equal(hits.rows[0].matchedFileCount,10000); assert.equal(hits.rows[0].matchedFiles.length,5); assert.equal(page.total,10000); assert.equal(page.rows.length,50); assert.ok(ticks>0); t.diagnostic('10,000 nested files, grouped search and page: '+Math.round(performance.now()-start)+' ms; ticks: '+ticks);
    });
    await t.test('10,000 real files in one category: import conflict and direct lookup',async () => {
      const c = await service.addCategory(l1.id,'万文件'), folder = path.join(l1.root,'万文件')
      const start = performance.now()
      for (let offset=0;offset<10000;offset+=100) await Promise.all(Array.from({ length:100 },(_,i) => fs.writeFile(path.join(folder,'文件-'+(offset+i)+'.txt'),'')))
      const queryStart = performance.now()
      const a = await service.importFile(l1.id,await source('文件-9999.txt'),c.id,m())
      assert.equal(a.fileName,'文件-9999 (1).txt'); assert.ok(await exists(await service.pathForAsset(a.id)))
      t.diagnostic('10,000 actual files created: ' + Math.round(queryStart-start) + ' ms; import and direct lookup: ' + Math.round(performance.now()-queryStart) + ' ms')
    })
    await t.test('100,000 metadata records across libraries: FTS, filters, pagination and event-loop responsiveness',async () => {
      await db.close()
      const sqlite = new Database(dbPath); sqlite.pragma('foreign_keys=ON')
      const c1 = sqlite.prepare("SELECT id FROM categories WHERE libraryId=? AND name='视频'").get(l1.id).id, c2 = sqlite.prepare("SELECT id FROM categories WHERE libraryId=? AND name='视频'").get(l2.id).id
      const insert = sqlite.prepare("INSERT INTO assets(libraryId,categoryId,relativePath,pathKey,fileName,originalName,sourcePath,size,importedAt,modifiedAt,state,title,company,password,tags,description,rawText,extra,searchText) VALUES (@libraryId,@categoryId,@relativePath,@relativePath,@fileName,@fileName,'/测试来源',1,'2026-12-05T00:00:00Z','2026-12-05T00:00:00Z','active','性能标题','性能公司','','[\"性能标签\"]','性能说明','性能原文','{\"作者\":\"性能作者\"}',@searchText)")
      const start = performance.now()
      sqlite.transaction(() => {
        for (let i=0;i<100000;i++) { const fileName='性能文件-'+String(i).padStart(6,'0')+'.mp4'; insert.run({ libraryId:i%2 ? l1.id:l2.id,categoryId:i%2 ? c1:c2,relativePath:'视频/'+fileName,fileName,searchText:fileName+'\n视频/'+fileName+'\n性能标题\n性能公司\n性能标签\n性能说明\n性能原文\n性能作者' }) }
        sqlite.exec('DELETE FROM asset_search; INSERT INTO asset_search(rowid,text) SELECT id,searchText FROM assets;')
      })()
      const writeMs = performance.now()-start; sqlite.close(); await db.initialize(dbPath)
      let ticks=0; const timer=setInterval(() => ticks++,1), queryStart=performance.now()
      const first=await search({ term:'性能文件',company:'性能公司',category:'视频',limit:50 }), second=await search({ term:'性能文件',company:'性能公司',category:'视频',limit:50,offset:50 })
      const scoped=await search({ term:'性能作者',libraryId:l1.id }), missing=await search({ term:'无匹配性能关键词' })
      clearInterval(timer)
      assert.equal(first.total,100000); assert.equal(scoped.total,50000); assert.equal(missing.total,0); assert.equal(first.rows.length,50); assert.equal(new Set([...first.rows,...second.rows].map(a => a.id)).size,100); assert.ok(ticks>0)
      assert.deepEqual((await search({ term:'性能文件',limit:50 })).rows.map(a => a.id),first.rows.map(a => a.id))
      t.diagnostic('100,000 inserts and FTS: '+Math.round(writeMs)+' ms; 5 searches: '+Math.round(performance.now()-queryStart)+' ms; event-loop ticks: '+ticks)
      await db.close(); const verify=new Database(dbPath); assert.equal(verify.pragma('integrity_check',{ simple:true }),'ok'); assert.equal(verify.pragma('user_version',{ simple:true }),4); verify.close()
    })
    await t.test('unpacked worker loads shared chunks and native dependencies',async () => {
      const unpacked=path.join(directory,'resources','app.asar.unpacked'), workerDirectory=path.join(unpacked,'out','main'); await fs.mkdir(workerDirectory,{ recursive:true })
      for (const name of (await fs.readdir(runtime)).filter(n => n.endsWith('.js') && (n === 'db-worker.js' || n.startsWith('validation-')))) await fs.copyFile(path.join(runtime,name),path.join(workerDirectory,name))
      for (const name of ['better-sqlite3','bindings','file-uri-to-path']) await fs.cp(path.dirname(require.resolve(name+'/package.json')),path.join(unpacked,'node_modules',name),{ recursive:true })
      const worker=new Worker(path.join(workerDirectory,'db-worker.js'),{ workerData:{ dbPath:path.join(directory,'packaged','files.sqlite') } })
      function response() { return new Promise((resolve,reject) => { worker.once('error',reject); worker.once('message',message => message.error ? reject(new Error(message.error)) : resolve(message)) }) }
      try { assert.equal((await response()).id,0); const info=response(); worker.postMessage({ requestId:1,operation:'info' }); assert.equal((await info).result.ready,true); const closed=response(); worker.postMessage({ requestId:2,operation:'close' }); await closed } finally { await worker.terminate() }
    })
    await t.test('corrupt and unwritable databases report their original location without fallback',async () => {
      const corrupt=path.join(directory,'corrupt.sqlite'); await fs.writeFile(corrupt,'not sqlite'); await assert.rejects(db.initialize(corrupt),/无法打开本地资料库/); assert.equal((await db.getStorageInfo()).dbPath,corrupt); await db.close(); assert.equal(await fs.readFile(corrupt,'utf8'),'not sqlite')
      const blocked=path.join(directory,'blocked'); await fs.writeFile(blocked,'file'); await assert.rejects(db.initialize(path.join(blocked,'files.sqlite')),/无法打开本地资料库/); await db.close(); assert.equal(await fs.readFile(blocked,'utf8'),'file')
    })
  } finally { await db.close(); await fs.rm(directory,{ recursive:true,force:true }) }
})
