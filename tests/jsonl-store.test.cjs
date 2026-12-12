const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const { JsonlStore } = require(path.join(process.env.FILEM_TEST_RUNTIME,'jsonl-store.js'))
const { StorageEngine } = require(path.join(process.env.FILEM_TEST_RUNTIME,'storage-engine.js'))
async function fixture() {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'filem-jsonl-'))
  return { directory,file:path.join(directory,'records.jsonl') }
}
const library = id => ({ type:'library',id,data:{ id,name:'库'+id,root:'/库'+id,createdAt:'2026-12-06T00:00:00Z' } })
test('a durable transaction replays all records; compacted transactions are not replayed twice',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file)
  try {
    await store.load(); await store.commit([library(1),{ type:'category',id:1,data:{ id:1,libraryId:1,name:'文档' } }],{ ...store.counters,library:1,category:1 })
    const journal=await fs.readFile(store.journalPath,'utf8'); assert.equal(JSON.parse(journal.trim()).changes.length,2)
    await store.close(false); store=new JsonlStore(file); await store.load(); assert.equal(store.sequence,1); assert.equal(store.values('library').length,1); assert.equal(store.values('category').length,1)
    await store.compact(); assert.equal(await fs.readFile(store.journalPath,'utf8'),''); await store.close(false)
    await fs.writeFile(path.join(directory,'journal.jsonl'),journal)
    store=new JsonlStore(file); await store.load(); assert.equal(store.sequence,1); assert.equal(store.values('library').length,1)
    await store.commit([library(2)],{ ...store.counters,library:2 }); await store.close(); store=new JsonlStore(file); await store.load(); assert.equal(store.values('library').length,2); assert.equal(store.sequence,2)
    const snapshot=(await fs.readFile(file,'utf8')).trim().split('\n').map(line => JSON.parse(line)); assert.equal(snapshot[0].type,'header'); assert.equal(snapshot.filter(r => r.type==='library').length,2)
  } finally { await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('an incomplete journal tail is discarded while complete transactions remain intact',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file)
  try {
    await store.load(); await store.commit([library(1)],{ ...store.counters,library:1 }); const good=await fs.readFile(store.journalPath); await store.close(false)
    await fs.appendFile(path.join(directory,'journal.jsonl'),Buffer.concat([Buffer.from('{"sequence":2,"data":"半'),Buffer.from([0xe4,0xb8])]))
    store=new JsonlStore(file); await store.load(); assert.equal(store.sequence,1); assert.equal(store.values('library').length,1); assert.deepEqual(await fs.readFile(store.journalPath),good)
  } finally { await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('journal checksum failure rejects startup and preserves snapshot and log bytes',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file)
  try {
    await store.load(); await store.commit([library(1)],{ ...store.counters,library:1 }); await store.close(false)
    const snapshot=await fs.readFile(file),tx=JSON.parse((await fs.readFile(path.join(directory,'journal.jsonl'),'utf8')).trim()); tx.changes[0].data.name='被改动的名称'; const damaged=JSON.stringify(tx)+'\n'; await fs.writeFile(path.join(directory,'journal.jsonl'),damaged)
    store=new JsonlStore(file); await assert.rejects(store.load(),/校验失败/); assert.deepEqual(await fs.readFile(file),snapshot); assert.equal(await fs.readFile(path.join(directory,'journal.jsonl'),'utf8'),damaged)
  } finally { await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('missing snapshots never create a replacement empty store over existing journals',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file)
  try {
    await store.load(); await store.commit([library(1)],{ ...store.counters,library:1 }); await store.close(false); await fs.unlink(file)
    store=new JsonlStore(file); await assert.rejects(store.load(),/快照缺失/); await assert.rejects(fs.stat(file),{ code:'ENOENT' }); assert.ok((await fs.stat(path.join(directory,'journal.jsonl'))).size>0)
  } finally { await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('valid JSON with invalid application records is preserved instead of being compacted or overwritten',async () => {
  const { directory,file }=await fixture(),store=new JsonlStore(file)
  try {
    const text=JSON.stringify({ type:'header',version:1,sequence:0,counters:{ library:1,category:0,asset:0,file:0,legacy:0 } })+'\n'+JSON.stringify({ type:'library',id:1,data:{ id:1,root:'/invalid',name:17 } })+'\n'; await fs.writeFile(file,text)
    const engine=new StorageEngine(store); await assert.rejects(engine.load(),/资料库记录/); assert.equal(await fs.readFile(file,'utf8'),text)
  } finally { await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('write failures poison the writer, retain memory state, and recover an incomplete append on restart',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file); const original=fs.open
  try {
    fs.open=async (...args) => {
      const handle=await original(...args)
      if (args[0]!==store.journalPath) return handle
      return new Proxy(handle,{ get(target,key) {
        if (key==='appendFile') return async text => { await target.appendFile(text.slice(0,40)); throw new Error('模拟磁盘已满'); }
        const value=Reflect.get(target,key,target); return typeof value==='function' ? value.bind(target) : value
      } })
    }
    await store.load(); await assert.rejects(store.commit([library(1)],{ ...store.counters,library:1 }),/写入失败/); assert.equal(store.values('library').length,0); assert.equal(store.sequence,0); await assert.rejects(store.commit([library(2)],{ ...store.counters,library:2 }),/写入失败/); await store.close(false)
    fs.open=original; store=new JsonlStore(file); await store.load(); assert.equal(store.sequence,0); assert.equal(store.values('library').length,0); assert.equal((await fs.stat(store.journalPath)).size,0)
  } finally { fs.open=original; await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('snapshot rename failure leaves the durable journal available for recovery',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file); const original=fs.rename
  try {
    await store.load(); await store.commit([library(1)],{ ...store.counters,library:1 }); const snapshot=await fs.readFile(file)
    fs.rename=async (from,to) => { if (to===file) throw new Error('模拟快照替换失败'); return original(from,to) }
    await assert.rejects(store.compact(),/替换失败/); assert.deepEqual(await fs.readFile(file),snapshot); assert.ok((await fs.stat(store.journalPath)).size>0); await store.close(false)
    fs.rename=original; store=new JsonlStore(file); await store.load(); assert.equal(store.values('library').length,1)
  } finally { fs.rename=original; await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('Windows append handles cannot truncate; compaction and tail recovery still preserve later appends',
  // 模拟 Windows 追加句柄的截断权限限制，验证整理和崩溃恢复均保留完整事务。
  async () => {
    // 使用隔离日志，并只对追加模式句柄模拟系统的 EPERM 错误。
    const { directory,file }=await fixture(),original=fs.open;
    let store=new JsonlStore(file),denied=0;
    // 保持真实文件读写，仅限制追加句柄的截断方法。
    fs.open=async (...args) => {
      // 非日志文件及普通读写句柄继续使用真实文件系统。
      const handle=await original(...args);
      if (args[0]!==store.journalPath || args[1]!=='a+') return handle;
      return new Proxy(handle,{
        // 模拟追加句柄缺少修改文件长度的权限，其余方法保持原行为。
        get(target,key) {
          // Windows 的追加句柄截断应返回用户遇到的系统错误。
          if (key==='truncate') return (
            // 拒绝使用追加句柄清空或裁剪日志。
            async () => {
              // 记录错误调用，防止整理或恢复静默跳过截断。
              denied++;
              throw Object.assign(new Error('operation not permitted, ftruncate'),{ code:'EPERM',syscall:'ftruncate' });
            }
          );
          // 将真实文件句柄方法绑定到原实例，保留追加和关闭行为。
          const value=Reflect.get(target,key,target);
          return typeof value==='function' ? value.bind(target) : value;
        }
      });
    };
    try {
      // 整理必须清空日志，后续追加仍从文件末尾写入且不会产生空洞。
      await store.load(); await store.commit([library(1)],{ ...store.counters,library:1 });
      await store.compact(); assert.equal(await fs.readFile(store.journalPath,'utf8'),'');
      await store.commit([library(2)],{ ...store.counters,library:2 });
      const journal=await fs.readFile(store.journalPath,'utf8');
      assert.equal(JSON.parse(journal.trim()).sequence,2);
      await store.close(false);
      // 重启时只裁掉不完整的尾部，保留快照和第二条完整事务。
      await fs.appendFile(store.journalPath,'{"sequence":3,"changes":');
      store=new JsonlStore(file); await store.load();
      assert.equal(await fs.readFile(store.journalPath,'utf8'),journal);
      assert.equal(store.sequence,2); assert.equal(store.values('library').length,2);
      // 尾部恢复后继续追加并再次整理，重启验证所有记录均可恢复。
      await store.commit([library(3)],{ ...store.counters,library:3 }); await store.compact();
      assert.equal(await fs.readFile(store.journalPath,'utf8'),'');
      await store.close(false); store=new JsonlStore(file); await store.load();
      assert.equal(store.sequence,3); assert.equal(store.values('library').length,3);
      assert.equal(denied,0);
    } finally {
      // 恢复文件系统方法并释放测试存储，避免影响其他测试。
      fs.open=original; await store.close(false); await fs.rm(directory,{ recursive:true,force:true });
    }
  });
test('concurrent writers are rejected; locks from crashed processes are recovered',async () => {
  const { directory,file }=await fixture(); let store=new JsonlStore(file)
  try {
    await store.load(); const other=new JsonlStore(file); await assert.rejects(other.load(),/另一个/); await store.close(false)
    const child=spawnSync(process.execPath,['-e',"const {JsonlStore}=require(process.env.FILEM_STORE_MODULE);(async()=>{const s=new JsonlStore(process.env.FILEM_STORE_PATH);await s.load();await s.commit([{type:'library',id:1,data:{id:1,name:'崩溃前保存',root:'/库'}}],{...s.counters,library:1});process.exit(0)})().catch(e=>{console.error(e);process.exit(1)})"],{ env:{ ...process.env,FILEM_STORE_MODULE:path.join(process.env.FILEM_TEST_RUNTIME,'jsonl-store.js'),FILEM_STORE_PATH:file },encoding:'utf8' })
    assert.equal(child.status,0,child.stderr); store=new JsonlStore(file); await store.load(); assert.equal(store.values('library')[0].name,'崩溃前保存')
  } finally { await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
test('failed lock initialization removes its own lock and allows a clean retry',async () => {
  const { directory,file }=await fixture(); const original=fs.open; let store=new JsonlStore(file)
  try {
    fs.open=async (...args) => {
      const handle=await original(...args)
      if (!String(args[0]).endsWith('.storage.lock')) return handle
      return new Proxy(handle,{ get(target,key) {
        if (key==='sync') return async () => { throw new Error('模拟锁同步失败') }
        const value=Reflect.get(target,key,target); return typeof value==='function' ? value.bind(target) : value
      } })
    }
    await assert.rejects(store.load(),/锁同步失败/); await assert.rejects(fs.stat(path.join(directory,'.storage.lock')),{ code:'ENOENT' }); fs.open=original
    store=new JsonlStore(file); await store.load(); await store.commit([library(1)],{ ...store.counters,library:1 }); assert.equal(store.values('library').length,1)
  } finally { fs.open=original; await store.close(false); await fs.rm(directory,{ recursive:true,force:true }) }
})
