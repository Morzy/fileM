const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomUUID, createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { Worker } = require('node:worker_threads')
const { JsonlStore } = require(path.join(process.env.FILEM_TEST_RUNTIME,'jsonl-store.js'))
const runtime = process.env.FILEM_TEST_RUNTIME
const storage = require(path.join(runtime,'storage.js'))
const { LibraryService } = require(path.join(runtime,'library-service.js'))
const { emptyMetadata } = require(path.join(runtime,'storage-types.js'))
const { filename } = require(path.join(runtime,'validation.js'))
const { getDataPath,getWorkerPath } = require(path.join(runtime,'storage-path.js'))
const m = (company = 'A') => ({ ...emptyMetadata(),title:'资料标题',company,tags:['中文标签','tag'],rawText:'完整原文 100%_ ÄBC',extra:{ author:'作者',nested:{ year:2026 } } })
const idOf = s => ({ dev:s.dev,ino:s.ino,size:s.size,mtimeMs:s.mtimeMs })
async function exists(p) { try { await fs.stat(p); return true } catch (e) { if (e.code === 'ENOENT') return false; throw e } }
async function digest(p) { return createHash('sha256').update(await fs.readFile(p)).digest('hex') }
test('local library integration',
// 验证文件移动归档、文件夹原地索引及历史任务兼容性。
async t => {
  // 使用隔离的数据目录，避免测试访问用户资料。
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'filem-library-'))
  const dataPath = path.join(directory,'应用目录','data','records.jsonl')
  await fs.mkdir(path.dirname(dataPath),{ recursive:true })
  const seed = new JsonlStore(dataPath); await seed.load();
  await seed.commit([{ type:'legacy',id:1,data:{ id:1,filePath:'/旧资料/游戏.zip',fileName:'游戏.zip',type:'game',scannedAt:'2026-01-01' } }],{ ...seed.counters,legacy:1 }); await seed.close();
  const oldTestFile=path.join(path.dirname(dataPath),'files.sqlite'); await fs.writeFile(oldTestFile,'旧测试数据库，保持不变');
  const trash = path.join(directory,'模拟回收站'); await fs.mkdir(trash)
  const service = new LibraryService(p => fs.rename(p,path.join(trash,randomUUID() + path.basename(p))))
  let l1,l2,asset1
  const source = async (name,contents = '完整视频内容') => { const p = path.join(directory,name); await fs.writeFile(p,contents); return p }
  const categories = id => storage.request({ operation:'categories',libraryId:id })
  const cat = async (id,name) => (await categories(id)).find(c => c.name === name).id
  const search = query => storage.request({ operation:'search',query })
  async function planned(name,stage = 'planned') {
    const src = await source('恢复源-' + name), target = path.join(l1.root,'其他',name)
    const s = idOf(await fs.stat(src))
    const a = { ...m(),libraryId:l1.id,categoryId:await cat(l1.id,'其他'),relativePath:'其他/' + name,fileName:name,originalName:name,sourcePath:src,size:s.size,importedAt:new Date().toISOString(),modifiedAt:new Date(s.mtimeMs).toISOString(),state:'active' }
    return { id:randomUUID(),kind:'import',libraryId:l1.id,source:src,target,sourceIdentity:s,stage,asset:a,createdAt:new Date().toISOString() }
  }
  // 初始化独立存储后逐项验证业务流程，最后统一释放测试资源。
  try {
    await t.test('paths and Windows names',() => {
      assert.equal(getDataPath({ packaged:false,executablePath:'/electron',appPath:'/project' }),path.join('/project','data','records.jsonl'))
      assert.equal(getDataPath({ packaged:true,executablePath:'/install/FileM.exe',appPath:'/install/resources/app.asar' }),path.join('/install','data','records.jsonl'))
      assert.equal(getDataPath({ packaged:true,executablePath:'/temp/FileM.exe',appPath:'/temp',portableDirectory:'/portable' }),path.join('/portable','data','records.jsonl'))
      assert.equal(getWorkerPath(path.join('/resources','app.asar','out','main')),path.join('/resources','app.asar.unpacked','out','main','storage-worker.js'))
      for (const name of ['CON','NUL.txt','COM1.zip','../escape','a/b','a\\b','bad?name','tail.','tail ','a\0b','a\nb']) assert.throws(() => filename(name),/Windows/)
      assert.equal(filename('资料 100%_ 文件.mp4'),'资料 100%_ 文件.mp4')
    })
    await t.test('JSONL startup loads readonly records and leaves old test files untouched',async () => {
      await storage.initialize(dataPath);
      const info=await storage.getStorageInfo(); assert.equal(info.legacyRecords,1); assert.equal(info.totalRecords,0); assert.equal(info.dataPath,dataPath);
      const records=(await fs.readFile(dataPath,'utf8')).trim().split('\n').map(line => JSON.parse(line)); assert.equal(records[0].type,'header'); assert.equal(records.find(r => r.type==='legacy').data.fileName,'游戏.zip');
      assert.equal((await storage.request({ operation:'legacy',term:'游戏',limit:50,offset:0 })).total,1); assert.equal(await fs.readFile(oldTestFile,'utf8'),'旧测试数据库，保持不变');
    });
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
    await t.test('same-filesystem moves rename without copying, hashing or syncing file contents',
      // 验证同盘只更新路径，大文件保持身份且不读取内容。
      async () => {
      // 禁止摘要与硬链接，确认同盘移动完全使用直接重命名。
      const originalDigest=service.digest,originalLink=fs.link;
      // 任意内容校验或硬链接操作都说明没有走直接移动。
      const forbidden=async () => {
        // 测试必须在读取大文件内容之前失败。
        throw new Error('同盘移动不应复制、硬链接或计算摘要');
      };
      service.digest=forbidden; fs.link=forbidden;
      try {
        // 使用稀疏大文件验证容量与文件身份在移动后完全保持。
        const src=await source('同盘直接移动.bin',''); await fs.truncate(src,2*1024**3); const before=idOf(await fs.stat(src));
        const categoryId=await cat(l1.id,'其他'),taskId=randomUUID(),a=await service.importFile(l1.id,src,categoryId,m(),taskId);
        assert.equal(await exists(src),false); assert.deepEqual(idOf(await fs.stat(await service.pathForAsset(a.id))),before);
        const task=await storage.request({ operation:'taskDetail',id:taskId }); assert.equal(task.transferMode,'rename'); assert.equal(task.stage,'done'); assert.equal(task.digest,undefined);
        // 同盘改名同样无需摘要，遇到已有同名文件只增加显示名称后缀。
        await fs.writeFile(path.join(l1.root,'其他','不能覆盖.bin'),'existing');
        const changed=await service.relocate(a.id,categoryId,'不能覆盖.bin'); assert.equal(changed.fileName,'不能覆盖 (1).bin'); assert.equal(await fs.readFile(path.join(l1.root,'其他','不能覆盖.bin'),'utf8'),'existing'); assert.deepEqual(idOf(await fs.stat(await service.pathForAsset(a.id))),before);
      } finally {
        // 恢复摘要和硬链接接口，供跨盘及历史任务测试使用。
        service.digest=originalDigest; fs.link=originalLink;
      }
    });
    await t.test('rename commit failures restore sources and permission errors never trigger copying',
      // 验证提交失败能回退同盘移动，权限错误不能伪装为跨盘复制。
      async () => {
      // 在文件已移动后拒绝事务提交，源文件必须自动恢复。
      const originalRequest=storage.request,categoryId=await cat(l1.id,'其他'),src=await source('同盘提交失败.txt','restore');
      // 模拟存储端拒绝当前文件的提交。
      storage.request=async command => {
        // 只让当前任务在资料提交前失败。
        if(command.operation==='commit' && command.task.asset.fileName==='同盘提交失败.txt') throw new Error('模拟资料提交失败');
        return originalRequest(command);
      };
      try { await assert.rejects(service.importFile(l1.id,src,categoryId,m()),/模拟资料提交失败/); } finally { storage.request=originalRequest; }
      assert.equal(await fs.readFile(src,'utf8'),'restore'); assert.equal(await exists(path.join(l1.root,'其他','同盘提交失败.txt')),false); assert.equal((await search({ term:'同盘提交失败' })).total,0);
      // 权限拒绝时撤销空占位并保留来源，不尝试复制绕过权限错误。
      const originalRename=fs.rename,originalDigest=service.digest,denied=await source('同盘权限拒绝.txt','keep');
      // 拒绝当前来源的重命名，模拟 Windows 文件被其他进程占用。
      fs.rename=async (from,to) => {
        // 仅当前来源返回权限错误。
        if(path.basename(from)==='同盘权限拒绝.txt') throw Object.assign(new Error('文件被占用'),{ code:'EPERM' });
        return originalRename(from,to);
      };
      // 若错误地退回复制并校验，测试会明确失败。
      service.digest=async () => {
        // 权限错误不能启动副本摘要计算。
        throw new Error('权限错误不应退回复制');
      };
      try { await assert.rejects(service.importFile(l1.id,denied,categoryId,m()),/文件被占用/); } finally { fs.rename=originalRename; service.digest=originalDigest; }
      assert.equal(await fs.readFile(denied,'utf8'),'keep'); assert.equal(await exists(path.join(l1.root,'其他','同盘权限拒绝.txt')),false);
    });
    await t.test('rename restarts recover reservations, completed moves and interrupted rollback without overwrites',
      // 验证重命名前后中断和回退中断都保留数据，并保护未知目标及重新出现的来源。
      async () => {
      // 创建同盘任务，分别模拟尚未移动、只保留名称和已完成移动。
      const untouched=await planned('直接恢复计划.txt'); untouched.transferMode='rename';
      const reserved=await planned('直接恢复占位.txt'); reserved.transferMode='rename'; await fs.writeFile(reserved.target,''); reserved.reservationIdentity=idOf(await fs.stat(reserved.target));
      const moved=await planned('直接恢复已移动.txt'); moved.transferMode='rename'; await fs.writeFile(moved.target,''); moved.reservationIdentity=idOf(await fs.stat(moved.target));
      for(const task of [untouched,reserved,moved]) await storage.request({ operation:'taskSave',task });
      await fs.rename(moved.source,moved.target); await fs.writeFile(moved.source,'原位置后续新增');
      // 回退已经开始时只恢复源位置，不重新提交用户取消的移动。
      const rollback=await planned('直接恢复回退.txt'); rollback.source=await fs.realpath(rollback.source); rollback.transferMode='rename'; await fs.rename(rollback.source,rollback.target); await fs.writeFile(rollback.source,''); rollback.rollbackIdentity=idOf(await fs.stat(rollback.source)); await storage.request({ operation:'taskSave',task:rollback });
      // 未知的同名目标不能被重命名覆盖或清理。
      const unknown=await planned('直接恢复未知.txt'); unknown.transferMode='rename'; await fs.writeFile(unknown.target,'外部已有文件'); await storage.request({ operation:'taskSave',task:unknown });
      await storage.close(); await storage.initialize(dataPath); await service.recover();
      for(const task of [untouched,reserved,moved]) { assert.equal(await fs.readFile(task.target,'utf8'),'完整视频内容'); assert.equal((await search({ term:task.asset.fileName })).total,1); }
      assert.equal(await fs.readFile(moved.source,'utf8'),'原位置后续新增'); assert.equal(await fs.readFile(rollback.source,'utf8'),'完整视频内容'); assert.equal(await exists(rollback.target),false); assert.equal((await search({ term:rollback.asset.fileName })).total,0);
      assert.ok(await exists(unknown.source)); assert.equal(await fs.readFile(unknown.target,'utf8'),'外部已有文件'); assert.equal((await storage.request({ operation:'tasks' })).find(
        // 查找无法确认归属的目标任务。
        task => {
          // 使用任务 ID 定位恢复结果。
          return task.id===unknown.id;
        }).stage,'needs-review');
      // 已提交但回包丢失时不能回退数据，恢复也不能删除源位置新文件。
      const lost=await source('同盘回包丢失.txt','committed'),original=storage.request;
      // 提交成功后模拟调用者没有收到响应。
      storage.request=async command => {
        // 真实事务先写入，随后只丢弃当前导入的回包。
        const result=await original(command);
        if(command.operation==='commit' && command.task.asset.fileName==='同盘回包丢失.txt') throw new Error('同盘回包丢失');
        return result;
      };
      try { await assert.rejects(service.importFile(l1.id,lost,await cat(l1.id,'其他'),m()),/回包丢失/); } finally { storage.request=original; }
      assert.equal(await exists(lost),false); await fs.writeFile(lost,'new source'); await service.recover(); const hit=await search({ term:'同盘回包丢失.txt' }); assert.equal(hit.total,1); assert.equal(hit.rows[0].state,'active'); assert.equal(await fs.readFile(lost,'utf8'),'new source'); assert.equal(await fs.readFile(await service.pathForAsset(hit.rows[0].id),'utf8'),'committed');
    });
    await t.test('Windows file copies use writable sync handles',
      // 模拟 Windows 拒绝只读句柄同步，验证跨盘文件复制正常完成。
      async () => {
      // 保留真实文件操作，仅模拟 Windows FlushFileBuffers 的句柄权限限制。
      const originalOpen=fs.open,originalRename=fs.rename,platform=Object.getOwnPropertyDescriptor(process,'platform'); let synced=0,failSync=false;
      // 在任意测试主机上选择 Windows 分支，模拟真实系统的同步权限要求。
      Object.defineProperty(process,'platform',{ ...platform,value:'win32' });
      // 文件导入模拟跨盘以验证复制时的同步权限。
      fs.rename=async (from,to) => {
        // 仅让本测试的文件任务返回跨文件系统错误。
        if(path.basename(from).startsWith('Windows同步') || path.basename(from)==='真实同步失败.txt') throw Object.assign(new Error('跨盘'),{ code:'EXDEV' });
        return originalRename(from,to);
      };
      // 为普通文件句柄注入同步权限检查，目录同步沿用真实实现。
      fs.open=async (...args) => {
        // 创建真实句柄，以继续验证文件内容和资源关闭行为。
        const handle=await originalOpen(...args), stats=await handle.stat();
        if(!stats.isFile()) return handle;
        const originalSync=handle.sync;
        // 只读句柄模拟 EPERM，可写句柄可另行模拟实际磁盘 I/O 失败。
        handle.sync=async () => {
          // Windows 的同步操作必须具备写权限，权限错误不能被忽略。
          if(args[1]==='r') throw Object.assign(new Error('operation not permitted, fsync'),{ code:'EPERM',syscall:'fsync' });
          if(failSync) throw Object.assign(new Error('模拟可写句柄同步失败'),{ code:'EIO',syscall:'fsync' });
          synced++;
          return originalSync.call(handle);
        };
        return handle;
      };
      try {
        // 跨盘复制导入和后续改名均需同步目标文件，且不截断其内容。
        const src=await source('Windows同步权限.txt','sync contents'),categoryId=await cat(l1.id,'其他');
        const a=await service.importFile(l1.id,src,categoryId,m()); assert.equal(await exists(src),false); assert.equal(await fs.readFile(await service.pathForAsset(a.id),'utf8'),'sync contents');
        await service.relocate(a.id,categoryId,'Windows同步改名.txt'); assert.equal(await fs.readFile(await service.pathForAsset(a.id),'utf8'),'sync contents');
        assert.ok(synced>=2);
        // 真正的同步错误必须中止导入并保留来源，不能为了兼容性吞掉异常。
        failSync=true; const failed=await source('真实同步失败.txt','keep source');
        await assert.rejects(service.importFile(l1.id,failed,categoryId,m()),/模拟可写句柄同步失败/); assert.ok(await exists(failed)); assert.equal(await exists(path.join(l1.root,'其他','真实同步失败.txt')),false); assert.equal((await search({ term:'真实同步失败' })).total,0);
      } finally {
        // 恢复文件打开接口和平台标识，避免影响其他导入与恢复测试。
        fs.open=originalOpen;
        fs.rename=originalRename;
        Object.defineProperty(process,'platform',platform);
      }
    });
    await t.test('same-name collisions never overwrite; copy fallback validates contents',
      // 模拟跨文件系统并验证同名文件不会被覆盖。
      async () => {
      // 准备已有同名文件，并让直接移动返回跨盘错误。
      const categoryId = await cat(l1.id,'其他'), target = path.join(l1.root,'其他','同名.zip')
      await fs.writeFile(target,'原有文件')
      const src = await source('同名.zip','新压缩包内容')
      const originalRename = fs.rename
      // 强制进入跨盘复制分支。
      fs.rename = async () => {
        // 模拟源与目标位于不同文件系统。
        throw Object.assign(new Error('different device'),{ code:'EXDEV' });
      }
      try {
        const a = await service.importFile(l1.id,src,categoryId,m())
        assert.equal(a.fileName,'同名 (1).zip'); assert.equal(await fs.readFile(target,'utf8'),'原有文件'); assert.equal(await fs.readFile(await service.pathForAsset(a.id),'utf8'),'新压缩包内容'); assert.equal(await exists(src),false)
      } finally { fs.rename = originalRename }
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
      const task = await planned('事务失败.zip','ready'); await fs.link(task.source,task.target); task.targetIdentity = idOf(await fs.stat(task.target)); task.digest = await digest(task.target); task.asset.categoryId = await cat(l2.id,'其他'); await storage.request({ operation:'taskSave',task })
      const before = (await storage.getStorageInfo()).totalRecords
      await assert.rejects(storage.request({ operation:'commit',task }),/分类不属于/)
      assert.equal((await storage.getStorageInfo()).totalRecords,before); assert.equal((await storage.request({ operation:'tasks' })).find(t => t.id === task.id).stage,'ready'); assert.ok(await exists(task.source))
      task.asset.categoryId = await cat(l1.id,'其他'); await storage.request({ operation:'taskSave',task }); await service.recover(task.id)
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
    await t.test('cancel during transfer keeps source and removes only the owned target; busy blocks switching',
      // 就绪阶段取消直接移动后回退来源，任务期间仍阻止切换资料库。
      async () => {
      // 移动就绪但未提交时模拟用户取消。
      let cancelledService
      cancelledService = new LibraryService(
        // 取消测试不操作回收站。
        async () => {
          // 保留源文件。
        },
        // 目标已移动时取消以覆盖回退分支。
        task => {
          // 在提交前取消，要求恢复原位置。
          if(task.stage==='ready') cancelledService.cancel(task.id);
        })
      const src = await source('取消.bin',Buffer.alloc(2*1024*1024,42))
      const transfer = cancelledService.importFile(l1.id,src,await cat(l1.id,'其他'),m())
      await assert.rejects(cancelledService.switchLibrary(l2.id),/切换/)
      await assert.rejects(transfer,/取消/)
      assert.ok(await exists(src)); assert.equal(await exists(path.join(l1.root,'其他','取消.bin')),false); assert.equal((await search({ term:'取消.bin' })).total,0)
    })
    await t.test('source cleanup failure retains committed target and recovers on retry',
      // 跨盘复制清理失败时保留两端，重试仅删除已核验的来源。
      async () => {
      // 模拟跨盘及源文件被占用。
      const src = await source('待清理.zip'), canonical = await fs.realpath(src), original = fs.unlink, originalRename=fs.rename
      // 跨盘复制才有提交后的来源清理。
      fs.rename=async (from,to) => {
        // 仅当前来源模拟跨盘，其余任务保留真实重命名。
        if(from===canonical) throw Object.assign(new Error('跨盘'),{ code:'EXDEV' });
        return originalRename(from,to);
      };
      fs.unlink = async p => { if (p === canonical) throw new Error('源文件正被使用'); return original(p) }
      let a
      try { a = await service.importFile(l1.id,src,await cat(l1.id,'其他'),m()); assert.equal(a.state,'pending-cleanup'); assert.ok(await exists(src)); assert.ok(await exists(await service.pathForAsset(a.id))) }
      finally { fs.unlink = original; fs.rename=originalRename }
      await service.recover(); assert.equal(await exists(src),false); assert.equal((await service.asset(a.id)).state,'active')
    })
    await t.test('startup recovers planned, incomplete copy, ready and committed stages; unknown targets are preserved',async () => {
      const plannedTask = await planned('恢复计划.zip'); await storage.request({ operation:'taskSave',task:plannedTask })
      const partial = await planned('恢复部分.zip','target-created'); await fs.writeFile(partial.target,'半份'); partial.targetIdentity = idOf(await fs.stat(partial.target)); await storage.request({ operation:'taskSave',task:partial })
      const ready = await planned('恢复就绪.zip','ready'); await fs.link(ready.source,ready.target); ready.targetIdentity=idOf(await fs.stat(ready.target)); ready.digest=await digest(ready.source); await storage.request({ operation:'taskSave',task:ready })
      const committed = await planned('恢复已提交.zip','ready'); await fs.link(committed.source,committed.target); committed.targetIdentity=idOf(await fs.stat(committed.target)); committed.digest=await digest(committed.source); await storage.request({ operation:'taskSave',task:committed }); await storage.request({ operation:'commit',task:committed })
      const unknown = await planned('恢复未知.zip'); await fs.writeFile(unknown.target,'不可误删'); await storage.request({ operation:'taskSave',task:unknown })
      const lostLink = await planned('恢复链接窗口.zip'); await fs.link(lostLink.source,lostLink.target); await storage.request({ operation:'taskSave',task:lostLink })
      await storage.close(); await storage.initialize(dataPath); await service.recover()
      for (const task of [plannedTask,partial,ready,committed,lostLink]) { assert.equal(await exists(task.source),false); assert.equal(await fs.readFile(task.target,'utf8'),'完整视频内容') }
      assert.ok(await exists(unknown.source)); assert.equal(await fs.readFile(unknown.target,'utf8'),'不可误删'); assert.equal((await storage.request({ operation:'tasks' })).find(t => t.id === unknown.id).stage,'needs-review')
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
    await t.test('folder tasks only permit in-place indexing and reject all transfer paths',
      // 验证存储层拒绝任何文件夹搬运任务，原地索引仍可改名分类和移除。
      async () => {
      // 创建只在原地使用的目录，并准备不合法的目录搬运任务。
      const root=await folder('只允许原地索引'),categoryId=await cat(l1.id,'其他'),a=await service.importFile(l1.id,root,categoryId,m('禁止文件夹搬运'));
      const task={ id:randomUUID(),kind:'import',libraryId:l1.id,source:root,target:path.join(l1.root,'其他','非法搬运目标'),sourceIdentity:idOf(await fs.stat(root)),stage:'planned',createdAt:new Date().toISOString(),asset:{ ...a,storageMode:'managed' } };
      await assert.rejects(storage.request({ operation:'taskBegin',task }),/文件夹仅支持原地索引/);
      await assert.rejects(storage.request({ operation:'commit',task }),/文件夹仅支持原地索引/);
      // 即使标记为原地索引，只要源和目标不同也不能创建搬运任务。
      await assert.rejects(storage.request({ operation:'taskBegin',task:{ ...task,asset:{ ...task.asset,storageMode:'reference' } } }),/不能搬运/);
      assert.ok(await exists(path.join(root,'附件','产品说明.txt'))); assert.equal(await exists(task.target),false);
      // 正常原地索引继续支持显示名称、逻辑分类与移除，均不改变文件位置。
      const renamed=await service.relocate(a.id,await cat(l1.id,'文档'),'原地显示名称'); assert.equal(renamed.storageMode,'reference'); assert.equal(await service.pathForAsset(a.id),root);
      await service.refreshFolderIndex(a.id); await service.delete(a.id); assert.ok(await exists(path.join(root,'附件','产品说明.txt')));
    });
    await t.test('directory references preserve sources and group internal file matches',
      // 验证原地索引的搜索、打开、改分类及移除均不改动原目录。
      async () => {
      // 创建目录和内部文件，确认同批选择只保留父目录。
      const src = await folder('A公司资料'), child = path.join(src,'附件','产品说明.txt');
      const prepared = await service.prepare(l1.id,[src,child]); assert.equal(prepared.length,1); assert.equal(prepared[0].kind,'directory'); assert.equal(prepared[0].size,undefined);
      const a = await service.importFile(l1.id,src,await cat(l1.id,'文档'),{ ...m('文件夹公司A'),title:'A公司文档资料' });
      assert.equal(a.kind,'directory'); assert.equal(a.storageMode,'reference'); assert.equal(a.relativePath,'文档/A公司资料'); assert.equal(await exists(src),true);
      assert.equal(await exists(path.join(l1.root,'文档','A公司资料')),false);
      const actual = await service.pathForAsset(a.id); assert.equal(actual,src); assert.equal(await fs.readFile(child,'utf8'),'产品内容');
      // 内部文件命中沿用父资料的公司分类，打开路径仍指向源目录。
      const childHit=await search({ term:'产品说明',company:'文件夹公司A' }); assert.equal(childHit.total,1); assert.equal(childHit.rows[0].id,a.id); assert.equal(childHit.rows[0].matchedFileCount,1); const childId=childHit.rows[0].matchedFiles[0].id; assert.equal(await service.pathForIndexedFile(childId),child);
      assert.equal((await search({ term:src })).rows[0].id,a.id);
      assert.equal((await service.prepare(l2.id,[actual]))[0].existing.id,a.id);
      assert.equal((await service.prepare(l2.id,[child]))[0].existing.id,a.id);
      assert.equal((await service.importFile(l2.id,child,await cat(l2.id,'其他'),m())).id,a.id); assert.ok(await exists(child));
      // 改显示名称和分类不移动源文件夹，子文件 ID 保持稳定。
      const renamed = await service.relocate(a.id,await cat(l1.id,'其他'),'A公司完整文件夹'); assert.equal(renamed.relativePath,'其他/A公司完整文件夹'); assert.equal(await service.pathForIndexedFile(childId),child); assert.equal(await exists(src),true);
      await service.switchLibrary(l2.id); assert.equal(await service.pathForAsset(a.id),src);
      // 移除索引不调用回收站，搜索默认隐藏已移除记录。
      const indexOnly = new LibraryService(
        // 如果错误地尝试删除原目录，则使测试立即失败。
        async () => {
          // 原地索引移除不得触碰系统回收站。
          throw new Error('不得移动原文件夹');
        });
      await indexOnly.delete(a.id); assert.equal((await service.asset(a.id)).state,'deleted'); assert.ok(await exists(child));
      assert.equal((await search({ company:'文件夹公司A' })).total,0); assert.equal((await search({ term:'产品说明',company:'文件夹公司A',includeDeleted:true })).total,1); await assert.rejects(service.pathForIndexedFile(childId),/索引已移除/);
    });
    await t.test('folder preparation never traverses content and confirmed scans report cumulative progress',
      // 验证导入队列不等待统计，确认后才遍历并持续报告实际数量与容量。
      async () => {
      // 创建多文件目录，并记录后台的进度通知。
      const root=path.join(directory,'确认后才扫描'),nested=path.join(root,'子目录'); await fs.mkdir(nested,{recursive:true});
      for(let i=0;i<120;i++) await fs.writeFile(path.join(nested,'即时统计-'+i+'.txt'),'bytes');
      const canonical=await fs.realpath(root), originalRead=fs.readdir, originalStat=fs.lstat, events=[];
      const reporter=new LibraryService(
        // 索引测试不操作回收站。
        async () => {
          // 保留测试目录中的文件。
        },
        // 保存独立的进度快照，防止后续累计更新影响断言。
        task => {
          // 忽略与统计无关的计划通知。
          if(task.scanProgress) events.push({ ...task,scanProgress:{ ...task.scanProgress } });
        });
      // 准备队列期间禁止读取任何来源子目录。
      fs.readdir=async (...args) => {
        // 一旦准备流程递归统计，立即失败。
        if(path.resolve(args[0]).startsWith(canonical)) throw new Error('确认前不应遍历文件夹');
        return originalRead(...args);
      };
      try {
        const prepared=await reporter.prepare(l1.id,[canonical]); assert.equal(prepared[0].size,undefined); assert.equal(events.length,0);
      } finally {
        // 恢复目录读取接口，再进行真正的确认扫描。
        fs.readdir=originalRead;
      }
      // 模拟慢磁盘，验证扫描过程中至少收到一次非最终的累计进度。
      fs.lstat=async (...args) => {
        // 只延迟当前目录的子文件属性读取，不影响其他存储请求。
        if(String(args[0]).startsWith(canonical+path.sep)) await new Promise(
          // 延迟少量时间以覆盖扫描通知节流周期。
          resolve => {
            // 让出事件循环以允许界面处理进度消息。
            setTimeout(resolve,2);
          });
        return originalStat(...args);
      };
      let a;
      try { a=await reporter.importFile(l1.id,canonical,await cat(l1.id,'文档'),m()); } finally { fs.lstat=originalStat; }
      assert.equal(a.size,600); assert.equal(events[0].scanProgress.files,0); assert.deepEqual(events.at(-1).scanProgress,{ files:120,directories:1,size:600 });
      assert.ok(events.some(
        // 确认存在扫描尚未结束时的数量通知。
        event => {
          // 中间进度必须介于零和最终数量之间。
          return event.scanProgress.files>0 && event.scanProgress.files<120;
        }));
      // 后续新增文件可以重新扫描，最终统计与新增搜索结果一同更新。
      await fs.writeFile(path.join(nested,'后续新加.txt'),'new'); events.length=0;
      await reporter.refreshFolderIndex(a.id); assert.equal(events.at(-1).scanProgress.files,121); assert.equal(events.at(-1).scanProgress.size,603); assert.equal((await search({ term:'后续新加' })).rows[0].id,a.id);
      const before=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 });
      // 取消重新扫描时保留旧索引，不写入不完整的统计结果。
      let cancelled; cancelled=new LibraryService(
        // 重新扫描不使用系统回收站。
        async () => {
          // 原目录始终保留。
        },
        // 收到扫描开始通知后模拟取消。
        task => {
          // 零文件统计代表新扫描刚开始。
          if(task.scanProgress?.files===0) cancelled.cancel(task.id);
        });
      await fs.writeFile(path.join(nested,'取消后暂不索引.txt'),'keep'); await assert.rejects(cancelled.refreshFolderIndex(a.id),/取消/);
      assert.deepEqual(await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }),before); assert.equal((await search({ term:'取消后暂不索引' })).total,0); assert.ok(await exists(path.join(nested,'取消后暂不索引.txt')));
    });
    await t.test('same-name and empty folders are indexed without copies or hashes',
      // 验证重复名称与超大文件夹只建立索引，不产生搬运和内容校验。
      async () => {
      // 让复制、硬链接与内容摘要调用直接失败，以证明索引不依赖它们。
      const originalLink=fs.link, originalCopy=fs.copyFile, originalDigest=service.digest;
      // 禁止索引过程中执行任何复制或摘要操作。
      const forbidden = async () => {
        // 出现搬运或读取文件内容就判定回归失败。
        throw new Error('原地索引不应复制或读取文件内容');
      };
      fs.link=forbidden; fs.copyFile=forbidden; service.digest=forbidden;
      try {
        // 同名外部目录分别索引，资料库内已有同名内容保持原状。
        const src=await folder('同名文件夹.ext'), target=path.join(l1.root,'文档','同名文件夹.ext'); await fs.mkdir(target); await fs.writeFile(path.join(target,'不能覆盖.txt'),'原有内容');
        const a=await service.importFile(l1.id,src,await cat(l1.id,'文档'),m()); assert.equal(a.fileName,'同名文件夹.ext'); assert.equal(await service.pathForAsset(a.id),src);
        const second=path.join(directory,'另一个来源','同名文件夹.ext'); await fs.mkdir(second,{recursive:true});
        const b=await service.importFile(l1.id,second,await cat(l1.id,'文档'),m()); assert.equal(b.fileName,'同名文件夹.ext (1)'); assert.equal(await service.pathForAsset(b.id),await fs.realpath(second));
        assert.equal(await fs.readFile(path.join(target,'不能覆盖.txt'),'utf8'),'原有内容');
        // 稀疏文件模拟数百 GB 目录，索引只统计文件大小。
        const huge=path.join(src,'超大文件.bin'); await fs.writeFile(huge,''); await fs.truncate(huge,256*1024**3); await service.refreshFolderIndex(a.id); assert.ok((await service.asset(a.id)).size>=256*1024**3);
        const empty=path.join(directory,'空文件夹'); await fs.mkdir(empty); const c=await service.importFile(l2.id,empty,await cat(l2.id,'其他'),m()); assert.equal(c.size,0); assert.ok(await exists(empty)); assert.equal(await service.pathForAsset(c.id),await fs.realpath(empty));
      } finally {
        // 恢复文件系统接口，避免影响后续文件搬运测试。
        fs.link=originalLink; fs.copyFile=originalCopy; service.digest=originalDigest;
      }
    });
    await t.test('cancelled folder indexing preserves source and stays cancelled after restart',
      // 验证取消索引不会留下副本，且启动恢复不会擅自重新导入。
      async () => {
      // 在持久化计划后取消任务，避免进入扫描提交。
      let cancelledService; cancelledService=new LibraryService(
        // 此测试不需要执行回收站操作。
        async () => {
          // 保留所有测试源文件。
        },
        // 收到计划通知时模拟用户取消。
        task => {
          // 索引流程只有计划与完成状态，不会创建搬运目标。
          if(task.stage==='planned') cancelledService.cancel(task.id);
        });
      const src=await folder('取消文件夹'); await assert.rejects(cancelledService.importFile(l1.id,src,await cat(l1.id,'文档'),m()),/取消/);
      await storage.close(); await storage.initialize(dataPath); await service.recover();
      assert.ok(await exists(path.join(src,'附件','产品说明.txt'))); assert.equal(await exists(path.join(l1.root,'文档','取消文件夹')),false); assert.equal((await search({ term:'取消文件夹' })).total,0);
    });
    await t.test('folder commit failures and lost replies never delete sources or duplicate indexes',
      // 验证索引事务失败和回包丢失时保留源目录且恢复不会重复提交。
      async () => {
      // 注入提交错误，确认资料和内部索引都没有部分写入。
      const src=await folder('目录事务失败'), original=storage.request;
      // 使用错误分类模拟存储端拒绝提交。
      storage.request=command => {
        // 只破坏当前目录的提交请求。
        return original(command.operation==='commit' && command.task.source===src ? { ...command,task:{ ...command.task,asset:{ ...command.task.asset,categoryId:999999999 } } } : command);
      };
      try { await assert.rejects(service.importFile(l1.id,src,await cat(l1.id,'文档'),m()),/分类不属于/); } finally { storage.request=original; }
      assert.ok(await exists(path.join(src,'附件','产品说明.txt'))); assert.equal((await search({ term:'目录事务失败' })).total,0);
      await service.recover(); assert.equal((await search({ term:'目录事务失败' })).total,1); assert.ok(await exists(src));
      // 提交已经成功但调用者未收到响应时，重启后仅保留一份索引。
      const lost=await folder('目录回包丢失');
      // 模拟成功写入之后连接中断。
      storage.request=async command => {
        // 先执行真实提交再丢弃其响应。
        const result=await original(command);
        if(command.operation==='commit' && command.task.source===lost) throw new Error('回包丢失');
        return result;
      };
      try { await assert.rejects(service.importFile(l1.id,lost,await cat(l1.id,'文档'),m()),/回包丢失/); } finally { storage.request=original; }
      await storage.close(); await storage.initialize(dataPath); await service.recover(); assert.equal((await search({ term:'目录回包丢失' })).total,1); assert.ok(await exists(lost));
    });
    await t.test('offline referenced folders retain search and allow removing only their index',
      // 验证外部目录离线时保留搜索记录，并允许修改分类或移除索引。
      async () => {
      // 模拟用户在应用外暂时移走目录。
      const src=await folder('原地离线目录'), a=await service.importFile(l1.id,src,await cat(l1.id,'文档'),m()),away=src+'-离线';
      await fs.rename(src,away); await assert.rejects(service.pathForAsset(a.id),/不存在/); assert.equal((await service.asset(a.id)).state,'missing'); assert.equal((await search({ term:'原地离线目录' })).total,1);
      const updated=await service.relocate(a.id,await cat(l1.id,'游戏'),'离线资料显示名'); assert.equal(updated.state,'missing');
      // 放回原位置后恢复可用，再验证离线移除不删除实际文件。
      await fs.rename(away,src); assert.equal(await service.pathForAsset(a.id),src); assert.equal((await service.asset(a.id)).state,'active');
      await fs.rename(src,away); await service.delete(a.id); assert.equal((await service.asset(a.id)).state,'deleted'); assert.ok(await exists(path.join(away,'附件','产品说明.txt')));
    });
    await t.test('directory links are checked after confirmation and managed descendants are rejected early',
      // 确认前不扫描目录内容，确认后仍拒绝内部符号链接。
      async () => {
      // 已纳管路径可直接查记录，内部链接留到扫描阶段验证。
      await assert.rejects(service.prepare(l1.id,[path.join(l1.root,'文档')]),/单独纳管/);
      if (process.platform !== 'win32') { const src=await folder('含链接的文件夹'); await fs.symlink(path.join(directory,'不能移动.txt'),path.join(src,'链接')); assert.equal((await service.prepare(l1.id,[src]))[0].size,undefined); await assert.rejects(service.importFile(l1.id,src,await cat(l1.id,'其他'),m()),/符号链接/); assert.ok(await exists(src)); }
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
    await t.test('matching child files are bounded in folder previews and fully pageable with stable IDs',
      // 验证分页和分类变更保留原地内部路径及索引 ID。
      async () => {
      // 创建多文件目录，检查分页与分类变更后的路径。
      const root=path.join(directory,'分页索引文件夹'); await fs.mkdir(root); await fs.mkdir(path.join(root,'深层'));
      await Promise.all(Array.from({ length:65 },(_,i) => fs.writeFile(path.join(root,'深层','分页子文件-'+String(i).padStart(3,'0')+'.txt'),'page')));
      const a=await service.importFile(l1.id,root,await cat(l1.id,'文档'),m()); const hits=await search({ term:'分页子文件' }); assert.equal(hits.total,1); assert.equal(hits.rows[0].id,a.id); assert.equal(hits.rows[0].matchedFiles.length,5); assert.equal(hits.rows[0].matchedFileCount,65);
      const one=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'分页子文件',limit:50,offset:0 }),two=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'分页子文件',limit:50,offset:50 }); assert.equal(one.total,65); assert.equal(one.rows.length,50); assert.equal(two.rows.length,15); assert.equal(new Set([...one.rows,...two.rows].map(f => f.id)).size,65);
      const oldId=one.rows[0].id; await service.relocate(a.id,await cat(l1.id,'游戏'),'分页索引移动后'); assert.equal(await service.pathForIndexedFile(oldId),path.join(await fs.realpath(root),...one.rows[0].relativePath.split('/'))); assert.equal((await search({ term:'分页子文件' })).rows[0].id,a.id);
    });
    await t.test('explicit reindex reflects native changes and preserves unchanged file IDs',async () => {
      const source=await folder('更新内部索引'),a=await service.importFile(l1.id,source,await cat(l1.id,'文档'),m()),root=await service.pathForAsset(a.id);
      const original=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }),old=original.rows.find(f => f.fileName==='产品说明.txt'),unchanged=original.rows.find(f => f.fileName==='只在内部的文件.pdf');
      await fs.rename(path.join(root,'附件','产品说明.txt'),path.join(root,'附件','原生改名.txt')); await fs.writeFile(path.join(root,'新加唯一文件.txt'),'新增内容'); await service.refreshFolderIndex(a.id);
      const current=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }); assert.equal(current.total,3); assert.equal(current.rows.find(f => f.fileName===unchanged.fileName).id,unchanged.id); assert.notEqual(current.rows.find(f => f.fileName==='原生改名.txt').id,old.id); await assert.rejects(service.pathForIndexedFile(old.id),/索引已更新/);
      const added=(await search({ term:'新加唯一文件' })).rows[0]; assert.equal(added.id,a.id); assert.equal(added.matchedFiles[0].relativePath,'新加唯一文件.txt'); assert.equal((await service.asset(a.id)).title,a.title);
      await fs.unlink(path.join(root,'新加唯一文件.txt')); await assert.rejects(service.pathForIndexedFile(added.matchedFiles[0].id),/移动或删除/); await service.refreshFolderIndex(a.id); assert.equal((await search({ term:'新加唯一文件' })).total,0);
    });
    await t.test('a failing content-index transaction retains existing rows and search matches',async () => {
      const a=(await search({ term:'原生改名' })).rows[0],root=await service.pathForAsset(a.id),{ scanDirectoryAsset }=require(path.join(runtime,'directory-scan.js')),entries=(await scanDirectoryAsset(root)).filter(e => e.kind==='file');
      const before=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }); const broken=entries.map((e,i) => i===0 ? { ...e,relativePath:'事务新词.txt' } : { ...e,sourceIdentity:{ ...e.sourceIdentity,mtimeMs:NaN } });
      await assert.rejects(storage.request({ operation:'indexDirectory',assetId:a.id,entries:broken,modifiedAt:new Date().toISOString() }),/Invalid time/);
      assert.deepEqual(await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }),before); assert.equal((await search({ term:'事务新词' })).total,0); assert.equal((await search({ term:'原生改名' })).rows[0].id,a.id);
    });
    await t.test('indexed-file opening rejects redirected directories and keeps the last index if refresh fails',async () => {
      if (process.platform==='win32') return;
      const a=(await search({ term:'原生改名' })).rows[0],root=await service.pathForAsset(a.id),file=a.matchedFiles[0],external=path.join(directory,'索引外部'); await fs.mkdir(external); await fs.writeFile(path.join(external,'原生改名.txt'),'不能打开到外部');
      await fs.rename(path.join(root,'附件'),path.join(root,'旧附件')); await fs.symlink(external,path.join(root,'附件'));
      await assert.rejects(service.pathForIndexedFile(file.id),/重定向/); await assert.rejects(service.refreshFolderIndex(a.id),/符号链接/); assert.equal((await search({ term:'原生改名' })).rows[0].id,a.id); assert.equal(await fs.readFile(path.join(external,'原生改名.txt'),'utf8'),'不能打开到外部');
      await fs.unlink(path.join(root,'附件')); await fs.rename(path.join(root,'旧附件'),path.join(root,'附件'));
    });

    await t.test('folder image-index opt-out keeps every file and persists through edits, category changes, restart and reindex',
      // 验证原地索引的跳图选项在编辑、分类变更和重启后保持一致。
      async () => {
      // 导入包含图片与文本的目录，检查原文件和索引策略。
      const root=path.join(directory,'相册跳图演示'); await fs.mkdir(path.join(root,'照片','深层'),{ recursive:true });
      const contents={ '照片/IMG_SKIP_0830.JPG':'jpeg bytes','照片/深层/IMG_SKIP_0831.heic':'heic bytes','照片/深层/IMG_SKIP_0832.PNG':'png bytes','相册说明.pdf':'document','影片.mp4':'video' };
      for (const [relative,text] of Object.entries(contents)) await fs.writeFile(path.join(root,...relative.split('/')),text);
      const taskId=randomUUID(),a=await service.importFile(l1.id,root,await cat(l1.id,'文档'),m('相册索引公司'),taskId,{ skipImageIndex:true });
      assert.equal(a.skipImageIndex,true); assert.equal(a.size,Object.values(contents).reduce((n,text) => n+Buffer.byteLength(text),0)); assert.equal(await exists(root),true);
      let actual=await service.pathForAsset(a.id); for (const [relative,text] of Object.entries(contents)) assert.equal(await fs.readFile(path.join(actual,...relative.split('/')),'utf8'),text);
      const files=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 }); assert.deepEqual(files.rows.map(f => f.fileName).sort(),['影片.mp4','相册说明.pdf'].sort());
      assert.equal((await search({ term:'IMG_SKIP_' })).total,0); assert.equal((await search({ term:'IMG_SKIP_',regex:true })).total,0); assert.equal((await search({ company:'相册索引公司' })).rows[0].id,a.id);
      const task=await storage.request({ operation:'taskDetail',id:taskId }); assert.equal(task.asset.skipImageIndex,true); assert.equal(task.stage,'done'); assert.equal(task.asset.storageMode,'reference'); assert.equal(task.entries,undefined);
      await service.edit(a.id,m('相册索引公司')); assert.equal((await service.asset(a.id)).skipImageIndex,true);
      const moved=await service.relocate(a.id,await cat(l1.id,'游戏'),'跳图相册移动后'); assert.equal(moved.skipImageIndex,true); actual=await service.pathForAsset(a.id); assert.equal(await fs.readFile(path.join(actual,'照片','IMG_SKIP_0830.JPG'),'utf8'),'jpeg bytes');
      await storage.close(); await storage.initialize(dataPath); assert.equal((await service.asset(a.id)).skipImageIndex,true);
      await fs.writeFile(path.join(actual,'照片','IMG_SKIP_NEW.avif'),'new image'); await fs.writeFile(path.join(actual,'新增说明.txt'),'new document');
      const updated=await service.refreshFolderIndex(a.id); assert.equal(updated.skipImageIndex,true); assert.equal(updated.size,a.size+Buffer.byteLength('new imagenew document')); assert.equal((await search({ term:'IMG_SKIP_' })).total,0);
      assert.equal((await storage.request({ operation:'indexedFiles',assetId:a.id,term:'',limit:50,offset:0 })).total,3); assert.equal((await search({ term:'新增说明' })).rows[0].id,a.id);
    });
    await t.test('default folders and standalone images remain searchable; invalid options retain source files',async () => {
      const root=path.join(directory,'默认全部索引相册'); await fs.mkdir(root); await fs.writeFile(path.join(root,'DEFAULT_IMAGE_0830.webp'),'image');
      const a=await service.importFile(l2.id,root,await cat(l2.id,'其他'),m()); assert.equal(a.skipImageIndex,false); assert.equal((await search({ term:'DEFAULT_IMAGE_0830' })).rows[0].id,a.id);
      const sourcePath=await source('STANDALONE_IMAGE_0830.jpg','image'); await assert.rejects(service.importFile(l2.id,sourcePath,await cat(l2.id,'其他'),m(),randomUUID(),{ skipImageIndex:true }),/仅适用于文件夹/); assert.ok(await exists(sourcePath));
      await assert.rejects(service.importFile(l2.id,sourcePath,await cat(l2.id,'其他'),m(),randomUUID(),{ skipImageIndex:'yes' }),/布尔/); assert.ok(await exists(sourcePath));
      const single=await service.importFile(l2.id,sourcePath,await cat(l2.id,'其他'),m()); assert.equal((await search({ term:'STANDALONE_IMAGE_0830' })).rows[0].id,single.id);
    });
    await t.test('10,000 nested index entries stay grouped and leave the calling thread responsive',async () => {
      const root=path.join(directory,'内部索引性能目录'); await fs.mkdir(root); const a=await service.importFile(l1.id,root,await cat(l1.id,'文档'),m());
      const entries=Array.from({ length:10000 },(_,i) => ({ kind:'file',relativePath:'深层/内部性能-'+String(i).padStart(6,'0')+'.txt',sourceIdentity:{ dev:1,ino:i+1,size:1,mtimeMs:Date.now() } }));
      await storage.request({ operation:'indexDirectory',assetId:a.id,entries,modifiedAt:new Date().toISOString() });
      let ticks=0; const timer=setInterval(() => ticks++,1),start=performance.now(); const hits=await search({ term:'内部性能' }); const page=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'内部性能',limit:50,offset:5000 }); clearInterval(timer);
      assert.equal(hits.total,1); assert.equal(hits.rows[0].matchedFileCount,10000); assert.equal(hits.rows[0].matchedFiles.length,5); assert.equal(page.total,10000); assert.equal(page.rows.length,50); assert.ok(ticks>0); t.diagnostic('10,000 nested files, grouped search and page: '+Math.round(performance.now()-start)+' ms; ticks: '+ticks);
    });

    await t.test('regex matches metadata and nested filenames; invalid and expensive expressions leave the store usable',async () => {
      const literal=await search({ term:'资料标题|不存在' }); assert.equal(literal.total,0);
      const regex=await search({ term:'资料标题|不存在',regex:true }); assert.ok(regex.total>0);
      const nested=await search({ term:'^ÄBC.*\.txt$',regex:true }); assert.equal(nested.total,2); assert.ok(nested.rows.every(a => a.matchedFileCount===1));
      const a=nested.rows[0],page=await storage.request({ operation:'indexedFiles',assetId:a.id,term:'^ÄBC.*\.txt$',regex:true,limit:50,offset:0 }); assert.equal(page.total,1);
      await assert.rejects(search({ term:'[',regex:true }),/正则表达式无效/); assert.equal((await storage.getStorageInfo()).ready,true);
      const existing=(await search({ term:'分页子文件' })).rows[0]; await service.edit(existing.id,{ ...m('正则超时公司'),description:'a'.repeat(40000)+'!' });
      await assert.rejects(search({ term:'^(a+)+$',regex:true,libraryId:existing.libraryId,company:'正则超时公司' }),/超时/); assert.equal((await storage.getStorageInfo()).ready,true); await service.edit(existing.id,m());
    });
    await t.test('uncertain JSONL commit replies retain both files and recover without duplicate assets',
      // 模拟跨盘复制提交回包丢失，恢复时保留唯一资料记录。
      async () => {
      // 复制完成后让存储回包丢失，禁止贸然清理来源。
      const sourcePath=await source('提交回包丢失.zip'),canonical=await fs.realpath(sourcePath),original=storage.request,originalRename=fs.rename;
      // 当前来源模拟跨盘，继续验证复制事务的两端保留行为。
      fs.rename=async (from,to) => {
        // 跨盘复制需要保留来源直到提交结果得到确认。
        if(from===canonical) throw Object.assign(new Error('跨盘'),{ code:'EXDEV' });
        return originalRename(from,to);
      };
      storage.request=async command => { const result=await original(command); if (command.operation==='commit' && command.task.source===canonical) throw new Error('模拟提交回包丢失'); return result; };
      try { await assert.rejects(service.importFile(l1.id,sourcePath,await cat(l1.id,'其他'),m()),/回包丢失/); } finally { storage.request=original; fs.rename=originalRename; }
      assert.ok(await exists(sourcePath)); const hit=await search({ term:'提交回包丢失.zip' }); assert.equal(hit.total,1); assert.equal(hit.rows[0].state,'pending-cleanup'); assert.ok(await exists(await service.pathForAsset(hit.rows[0].id))); await service.recover(); assert.equal(await exists(sourcePath),false); assert.equal((await search({ term:'提交回包丢失.zip' })).total,1);
    });
    await t.test('manual filename records persist, search offline and never operate on files',
      // 验证历史名称记录的持久化、离线搜索、删除及文件操作隔离。
      async () => {
        // 保存前记录实际目录和任务，确保添加记录不产生文件副作用。
        const categoryId=await cat(l1.id,'其他'),name='仅历史记录验证.zip';
        const beforeFiles=await fs.readdir(path.join(l1.root,'其他'));
        const beforeTasks=await storage.request({ operation:'tasks' });
        const beforeCount=(await storage.getStorageInfo()).totalRecords;
        const a=await service.addRecord(l1.id,categoryId,'  '+name+'  ');
        assert.equal(a.storageMode,'record'); assert.equal(a.fileName,name);
        assert.equal(a.sourcePath,''); assert.equal(a.relativePath,''); assert.equal(a.state,'active');
        assert.deepEqual(await fs.readdir(path.join(l1.root,'其他')),beforeFiles);
        assert.deepEqual(await storage.request({ operation:'tasks' }),beforeTasks);
        assert.equal((await storage.getStorageInfo()).totalRecords,beforeCount+1);
        // 普通和正则搜索均按名称命中，并支持资料库与分类筛选。
        assert.equal((await search({ term:name })).rows[0].id,a.id);
        assert.equal((await search({ term:'^仅历史记录.*zip$',regex:true })).rows[0].id,a.id);
        assert.equal((await search({ term:name,libraryId:l1.id,category:'其他' })).total,1);
        assert.equal((await search({ term:name,libraryId:l2.id })).total,0);
        assert.equal((await search({ term:name,category:'视频' })).total,0);
        assert.equal((await storage.request({ operation:'assetByPath',libraryId:l1.id,relativePath:'' })),undefined);
        // 拒绝所有文件操作，同时保持记录可搜索且不变成文件缺失。
        await assert.rejects(service.pathForAsset(a.id),/仅供搜索/);
        await assert.rejects(service.relocate(a.id,categoryId,name),/仅供搜索/);
        await assert.rejects(service.edit(a.id,m()),/仅供搜索/);
        assert.equal((await service.asset(a.id)).state,'active');
        // 无效输入不消耗记录，不接受跨资料库分类或空文件名。
        await assert.rejects(service.addRecord(l1.id,categoryId,'  '),/Windows/);
        await assert.rejects(service.addRecord(l1.id,await cat(l2.id,'其他'),name),/分类不属于/);
        await assert.rejects(service.addRecord(l1.id,categoryId,'../越界.zip'),/Windows/);
        assert.equal((await storage.getStorageInfo()).totalRecords,beforeCount+1);
        // 资料库目录离线时仍可保存名称，且不会创建替代目录。
        const offline=l1.root+'-离线验证'; await fs.rename(l1.root,offline);
        let offlineRecord;
        try {
          offlineRecord=await service.addRecord(l1.id,categoryId,'离线历史记录验证.zip');
          assert.equal((await search({ term:offlineRecord.fileName })).rows[0].id,offlineRecord.id);
          assert.equal(await exists(l1.root),false);
          // 资料库离线时仍能删除纯记录，不创建替代目录或文件任务。
          const removable=await service.addRecord(l1.id,categoryId,'离线待删除记录.zip');
          await service.delete(removable.id);
          assert.equal((await search({ term:removable.fileName,includeDeleted:true })).total,0);
          assert.equal(await exists(l1.root),false);
        } finally {
          // 恢复测试资料库，避免影响后续文件导入验证。
          await fs.rename(offline,l1.root);
        }
        // 重启从同一个本地 JSONL 恢复记录，并核验没有对应文件任务。
        await storage.close();
        const persisted=new JsonlStore(dataPath); await persisted.load();
        assert.equal(persisted.get('asset',a.id).storageMode,'record');
        assert.equal(persisted.get('asset',offlineRecord.id).fileName,offlineRecord.fileName);
        assert.equal(persisted.values('task').some(
          // 检查历史记录是否意外创建文件任务。
          (task) => {
            // 纯记录的标识不应出现在任何文件任务中。
            return task.assetId===a.id || task.assetId===offlineRecord.id;
          }),false);
        await persisted.close(); await storage.initialize(dataPath);
        assert.equal((await search({ term:name })).rows[0].id,a.id);
        // 同名真实文件仍可正常导入，名称记录不占用实际归档路径。
        const imported=await service.importFile(l1.id,await source(name),categoryId,m());
        assert.equal(imported.fileName,name); assert.notEqual(imported.id,a.id);
        assert.equal((await search({ term:name })).total,2);
        assert.equal(await fs.readFile(await service.pathForAsset(imported.id),'utf8'),'完整视频内容');
        // 删除名称记录时保留同名真实文件，搜索缓存及记录数量同步减少。
        const countBeforeDelete=(await storage.getStorageInfo()).totalRecords;
        const tasksBeforeDelete=await storage.request({ operation:'tasks' });
        await assert.rejects(storage.request({ operation:'deleteRecord',id:imported.id }),/只能直接删除/);
        await service.delete(a.id);
        assert.equal((await storage.getStorageInfo()).totalRecords,countBeforeDelete-1);
        assert.deepEqual(await storage.request({ operation:'tasks' }),tasksBeforeDelete);
        assert.equal((await search({ term:name })).rows[0].id,imported.id);
        assert.equal((await search({ term:name,includeDeleted:true })).total,1);
        assert.equal(await fs.readFile(await service.pathForAsset(imported.id),'utf8'),'完整视频内容');
        await assert.rejects(service.asset(a.id),/记录不存在/);
        // 重启及快照整理后仍保持删除结果，不恢复已删除记录。
        await storage.close(); await storage.initialize(dataPath);
        await assert.rejects(service.asset(a.id),/记录不存在/);
        assert.equal((await search({ term:name,includeDeleted:true })).total,1);
        await service.delete(imported.id);
        assert.equal((await search({ term:name })).total,0);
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
    await t.test('100,000 JSONL metadata records: restart, cross-library filters, pagination and responsiveness',async () => {
      await storage.close(); const fixture=new JsonlStore(dataPath); await fixture.load();
      const cats=fixture.values('category'),c1=cats.find(c => c.libraryId===l1.id && c.name==='视频').id,c2=cats.find(c => c.libraryId===l2.id && c.name==='视频').id;
      const start=performance.now();
      for (let offset=0;offset<100000;offset+=500) {
        const counters={ ...fixture.counters },changes=[];
        for (let i=offset;i<offset+500;i++) { const fileName='性能文件-'+String(i).padStart(6,'0')+'.mp4',id=++counters.asset; changes.push({ type:'asset',id,data:{ ...m('性能公司'),id,kind:'file',libraryId:i%2 ? l1.id:l2.id,categoryId:i%2 ? c1:c2,relativePath:'视频/'+fileName,fileName,originalName:fileName,sourcePath:'/测试来源',size:1,importedAt:'2026-12-06T00:00:00Z',modifiedAt:'2026-12-06T00:00:00Z',state:'active',title:'性能标题',tags:['性能标签'],description:'性能说明',rawText:'性能原文',extra:{ 作者:'性能作者' } } }); }
        await fixture.commit(changes,counters);
      }
      await fixture.close(); const writeMs=performance.now()-start; await storage.initialize(dataPath);
      let ticks=0; const timer=setInterval(() => ticks++,1),queryStart=performance.now();
      const first=await search({ term:'性能文件',company:'性能公司',category:'视频',limit:50 }),second=await search({ term:'性能文件',company:'性能公司',category:'视频',limit:50,offset:50 }),scoped=await search({ term:'性能作者',libraryId:l1.id }),missing=await search({ term:'无匹配性能关键词' });
      clearInterval(timer); assert.equal(first.total,100000); assert.equal(scoped.total,50000); assert.equal(missing.total,0); assert.equal(first.rows.length,50); assert.equal(new Set([...first.rows,...second.rows].map(a => a.id)).size,100); assert.ok(ticks>0);
      assert.deepEqual((await search({ term:'性能文件',limit:50 })).rows.map(a => a.id),first.rows.map(a => a.id));
      const regex=await search({ term:'^性能文件-00000[0-9]\\.mp4$',regex:true }); assert.equal(regex.total,10);
      t.diagnostic('100,000 JSONL records written and compacted: '+Math.round(writeMs)+' ms; queries including regex: '+Math.round(performance.now()-queryStart)+' ms; ticks: '+ticks);
      await storage.close(); const verify=new JsonlStore(dataPath); await verify.load(); assert.ok(verify.values('asset').length>=100000); await verify.close();
    });
    await t.test('unpacked storage and regex workers run without native dependencies',async () => {
      const workerDirectory=path.join(directory,'resources','app.asar.unpacked','out','main'); await fs.mkdir(workerDirectory,{ recursive:true });
      for (const name of (await fs.readdir(runtime)).filter(n => n.endsWith('.js'))) await fs.copyFile(path.join(runtime,name),path.join(workerDirectory,name));
      const worker=new Worker(path.join(workerDirectory,'storage-worker.js'),{ workerData:{ dataPath:path.join(directory,'packaged','records.jsonl') } });
      function response() { return new Promise((resolve,reject) => { worker.once('error',reject); worker.once('message',message => message.error ? reject(new Error(message.error)) : resolve(message)); }); }
      try { assert.equal((await response()).id,0); const info=response(); worker.postMessage({ requestId:1,operation:'info' }); assert.equal((await info).result.ready,true); const regex=response(); worker.postMessage({ requestId:2,operation:'search',query:{ term:'空.*库',regex:true } }); assert.equal((await regex).result.total,0); const closed=response(); worker.postMessage({ requestId:3,operation:'close' }); await closed; } finally { await worker.terminate(); }
    });
    await t.test('corrupt and unwritable JSONL reports its original location without fallback',async () => {
      const corrupt=path.join(directory,'corrupt.jsonl'); await fs.writeFile(corrupt,'not jsonl'); await assert.rejects(storage.initialize(corrupt),/无法打开本地 JSONL/); assert.equal((await storage.getStorageInfo()).dataPath,corrupt); await storage.close(); assert.equal(await fs.readFile(corrupt,'utf8'),'not jsonl')
      const blocked=path.join(directory,'blocked'); await fs.writeFile(blocked,'file'); await assert.rejects(storage.initialize(path.join(blocked,'records.jsonl')),/无法打开本地 JSONL/); await storage.close(); assert.equal(await fs.readFile(blocked,'utf8'),'file')
    })
  } finally { await storage.close(); await fs.rm(directory,{ recursive:true,force:true }) }
})
