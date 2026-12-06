const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { randomUUID } = require('node:crypto')
const runtime = process.env.FILEM_TEST_RUNTIME
const { ConfigStore } = require(path.join(runtime,'config.js'))
const { LLMService,parseCandidate } = require(path.join(runtime,'llm.js'))
const { mergeCandidate } = require(path.join(runtime,'metadata.js'))
const { emptyMetadata } = require(path.join(runtime,'storage-types.js'))
test('LLM candidates validate types and preserve manual fields',() => {
  const fence=String.fromCharCode(96).repeat(3)
  const candidate = parseCandidate(fence+'json\n'+JSON.stringify({ title:'模型标题',company:'模型公司',tags:['候选'],category:'未知分类',extra:{ author:'模型作者' },year:2026 })+'\n'+fence)
  assert.equal(candidate.category,'未知分类'); assert.equal(candidate.metadata.extra.year,2026)
  const manual = { ...emptyMetadata(),title:'手动标题',company:'手动公司',tags:['手动标签'],rawText:'原文原样保留',extra:{ author:'手动作者' } }
  const merged=mergeCandidate(manual,candidate)
  assert.equal(merged.title,manual.title); assert.equal(merged.company,manual.company); assert.deepEqual(merged.tags,manual.tags); assert.equal(merged.rawText,manual.rawText); assert.equal(merged.extra.author,'手动作者'); assert.equal(merged.extra.year,2026)
  for (const value of ['not JSON','[]','null','{"tags":"bad"}','{"company":7}','{"extra":[]}','{"category":null}']) assert.throws(() => parseCandidate(value),/JSON|必须/)
})
test('encrypted and session-only keys; atomic config; no plain text on reads',async () => {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'filem-config-')), file=path.join(directory,'config.json')
  let available=true
  const vault={ isEncryptionAvailable:() => available,encryptString:value => Buffer.from(value.split('').reverse().join('')),decryptString:value => value.toString().split('').reverse().join('') }
  try {
    const config=new ConfigStore(file,vault); await config.load(); await config.setCurrentLibrary(3)
    const info=await config.update({ baseUrl:'http://localhost:1234/v1/',model:'local',apiKey:'secret-test-key' })
    assert.equal(info.hasKey,true); assert.equal(info.keyStorage,'encrypted'); assert.equal(info.baseUrl,'http://localhost:1234/v1'); assert.equal(config.key(),'secret-test-key'); assert.ok(!JSON.stringify(info).includes('secret-test-key')); assert.ok(!(await fs.readFile(file,'utf8')).includes('secret-test-key'))
    const reload=new ConfigStore(file,vault); await reload.load(); assert.equal(reload.currentLibraryId,3); assert.equal(reload.key(),'secret-test-key')
    available=false; await assert.rejects(async () => reload.key(),/无法解密/)
    await reload.update({ baseUrl:'http://localhost/v1',model:'local',apiKey:'session-only' }); assert.equal(reload.info().keyStorage,'session'); assert.equal(reload.key(),'session-only'); assert.ok(!(await fs.readFile(file,'utf8')).includes('session-only'))
    const restart=new ConfigStore(file,vault); await restart.load(); assert.equal(restart.info().hasKey,false)
    await reload.update({ baseUrl:'http://localhost/v1',model:'local',clearKey:true }); assert.equal(reload.info().hasKey,false)
    await assert.rejects(reload.update({ baseUrl:'file:///tmp',model:'x' }),/HTTP/); await assert.rejects(reload.update({ baseUrl:'https://user:password@host/v1',model:'x' }),/HTTP/)
    await fs.writeFile(file,'broken config'); await assert.rejects(new ConfigStore(file,vault).load(),/读取 config/); assert.equal(await fs.readFile(file,'utf8'),'broken config')
  } finally { await fs.rm(directory,{ recursive:true,force:true }) }
})
test('mock OpenAI-compatible service: payload, valid/invalid responses, timeout and cancellation',async t => {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'filem-llm-'))
  let mode='valid', received
  const sockets=new Set()
  const server=http.createServer(async (req,res) => {
    let body=''; for await (const chunk of req) body+=chunk
    received={ path:req.url,body:JSON.parse(body),authorization:req.headers.authorization }
    if (mode==='hang') return
    if (mode==='http-error') { res.writeHead(503); res.end('private provider detail'); return }
    if (mode==='bad-envelope') { res.end('not JSON'); return }
    if (mode==='oversized') { res.end('x'.repeat(2_000_001)); return }
    const content=mode==='invalid' ? 'not JSON' : mode==='bad-type' ? '{"tags":42}' : JSON.stringify({ title:'候选标题',company:'A',category:'未知分类',extra:{ year:2026 } })
    res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ choices:[{ message:{ content } }] }))
  })
  server.on('connection',socket => { sockets.add(socket); socket.on('close',() => sockets.delete(socket)) })
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve) })
  try {
    const config=new ConfigStore(path.join(directory,'config.json'),{ isEncryptionAvailable:() => false }); await config.load(); await config.update({ baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'mock-model',apiKey:'session-key' })
    const llm=new LLMService(config,200)
    await t.test('only raw text, basename and category names are sent',async () => {
      const result=await llm.analyze(randomUUID(),'公司 A，介绍原文','视频.mp4',['视频','其他'])
      assert.equal(result.category,'未知分类'); assert.equal(result.metadata.company,'A'); assert.equal(received.path,'/v1/chat/completions'); assert.equal(received.authorization,'Bearer session-key')
      assert.deepEqual(JSON.parse(received.body.messages[1].content),{ rawText:'公司 A，介绍原文',fileName:'视频.mp4',categories:['视频','其他'] }); assert.equal(received.body.model,'mock-model')
    })
    for (const [name,error] of [['invalid',/有效 JSON/],['bad-type',/tags/],['http-error',/HTTP 503/],['bad-envelope',/有效 JSON/],['oversized',/2 MB/]]) await t.test(name,async () => { mode=name; await assert.rejects(llm.analyze(randomUUID(),'原文','文件.zip',[]),error) })
    await t.test('timeout',async () => { mode='hang'; await assert.rejects(llm.analyze(randomUUID(),'原文','文件.zip',[]),/超过 60 秒/) })
    await t.test('explicit cancellation',async () => { mode='hang'; const id=randomUUID(), request=llm.analyze(id,'保留的原文','文件.zip',[]); llm.cancel(id); await assert.rejects(request,/取消/) })
    await t.test('unconfigured model keeps manual workflow usable',async () => { await config.update({ baseUrl:config.info().baseUrl,model:'' }); await assert.rejects(llm.analyze(randomUUID(),'原文','文件.zip',[]),/配置模型名/) })
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); await fs.rm(directory,{ recursive:true,force:true }) }
})
