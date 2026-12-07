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
